import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { readGcMark, type Config } from '@stim-cli/core/state';
import { testContext } from './_context.ts';
import { refreshKnownMarks } from '../daemon/mark-refresh.ts';
import { saveConfig } from '../workspace/config.ts';
import { projectPluginAt } from '../integrations/projects.ts';
import { FIXTURE_MARKER } from './_plugin-fixture.ts';
import { openGitReads } from '../workspace/git-reads.ts';
import * as gitCommands from '../workspace/git.ts';
import * as worktree from '../workspace/worktree.ts';
import { answered } from '../workspace/bounded-read.ts';
import { discoveredEvidence, scanSourceWrites } from '../workspace/discovered-activity.ts';
import { discoveredReads } from '../workspace/discovered-reads.ts';
import {
  discoverCheckouts,
  targetedCheckouts,
  discoveredOutside,
  recognition,
  selectDiscovered,
  type DiscoveryChild,
} from '../workspace/discovery.ts';
import { isBroadFolder } from '../workspace/broad-folder.ts';

vi.mock('../integrations/known-plugins.ts', async (actual) =>
  (await import('./_plugin-fixture.ts')).knownWithFixture(await actual()),
);

const locationRoots = vi.hoisted((): { home: string; temps: string[] } => ({ home: '', temps: [] }));
vi.mock('../workspace/protected-locations.ts', async (original) => {
  const real = await original<typeof import('../workspace/protected-locations.ts')>();
  return {
    isProtectedLocation: () => false,
    isHomeLocation: (path: string) => real.isHomeLocation(path, locationRoots),
  };
});

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    existsSync: vi.fn<typeof fs.existsSync>(fs.existsSync),
    realpathSync: Object.assign(vi.fn<typeof fs.realpathSync>(fs.realpathSync), {
      native: vi.fn<typeof fs.realpathSync.native>(fs.realpathSync.native),
    }),
  };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    readdir: vi.fn<typeof actual.readdir>(actual.readdir),
    lstat: vi.fn<typeof actual.lstat>(actual.lstat),
    realpath: vi.fn<typeof actual.realpath>(actual.realpath),
    stat: vi.fn<typeof actual.stat>(actual.stat),
  };
});

describe('isBroadFolder', () => {
  it('refuses the home folder, a folder holding it and the filesystem root, and accepts a folder below it', () => {
    expect(isBroadFolder('/Users/me', '/Users/me')).toBe(true);
    expect(isBroadFolder('/Users', '/Users/me')).toBe(true);
    expect(isBroadFolder('/', '/Users/me')).toBe(true);
    expect(isBroadFolder('/Users/me/Developer', '/Users/me')).toBe(false);
    expect(isBroadFolder('/Users/mentor', '/Users/me')).toBe(false);
  });
});

describe('selectDiscovered', () => {
  const child = (path: string, recognised = true) =>
    ({ path, origin: 'sibling', from: '/dev', recognised }) satisfies DiscoveryChild;

  it('keeps a linked worktree as is, a child only when recognised, and leaves covered paths to their workspace', () => {
    const found = selectDiscovered({
      known: ['/dev/app', '/dev/mono/apps/web'],
      worktrees: [
        { path: '/dev/wt-a', from: '/dev/main' },
        { path: '/dev/app', from: '/dev/main' },
        { path: '/dev/app/.worktrees/feat', from: '/dev/app' },
      ],
      children: [
        child('/dev/wt-a'),
        child('/dev/lib', false),
        child('/dev/app-two'),
        child('/dev/mono'),
        child('/dev/app/inner'),
      ],
    });
    expect(found.map(({ path, origin, reduceOnly }) => [path, origin, reduceOnly])).toEqual([
      ['/dev/app-two', 'sibling', undefined],
      ['/dev/app/.worktrees/feat', 'worktree', true],
      ['/dev/wt-a', 'worktree', undefined],
    ]);
  });
});

describe('scanSourceWrites', () => {
  let base: string;
  const old = new Date(Date.now() - 10 * 86_400_000);
  const age = (path: string) => utimesSync(path, old, old);

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'stim-discovery-scan-')));
    mkdirSync(join(base, 'src'));
    mkdirSync(join(base, 'node_modules'));
    writeFileSync(join(base, 'src', 'a.ts'), '');
    writeFileSync(join(base, 'node_modules', 'dep.js'), '');
    for (const path of [join(base, 'src', 'a.ts'), join(base, 'src'), join(base, 'node_modules', 'dep.js')]) age(path);
    age(join(base, 'node_modules'));
    age(base);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(base, { recursive: true, force: true });
  });

  it('ignores writes in dependency folders and sees one in source', async () => {
    const quiet = Date.now() - 86_400_000;
    writeFileSync(join(base, 'node_modules', 'new.js'), '');
    const idle = await scanSourceWrites(base, quiet);
    expect('newest' in idle && Math.abs(idle.newest - old.getTime()) < 5).toBe(true);
    writeFileSync(join(base, 'src', 'edit.ts'), '');
    const scan = await scanSourceWrites(base, quiet);
    expect('newest' in scan && scan.newest > quiet).toBe(true);
  });

  it('stops at once when the pass is aborted instead of reporting an idle checkout', async () => {
    await expect(scanSourceWrites(base, Date.now(), AbortSignal.abort())).rejects.toThrow(/abort/i);
  });

  const OUT_OF_TIME = { unknown: 'it could not check every source entry within 15 s' };
  const tree = (...names: string[]) => {
    const root = join(base, `tree-${names.join('-')}`);
    mkdirSync(root);
    for (const name of names) mkdirSync(join(root, name));
    for (const name of names) age(join(root, name));
    age(root);
    return root;
  };
  const slowIgnoreProbe = () =>
    vi.spyOn(gitCommands, 'gitAsync').mockImplementation(async () => {
      vi.advanceTimersByTime(20_000);
      return '';
    });

  it('reports unknown, never idle, when its time runs out on entries git ignores, and probes none after', async () => {
    const quiet = Date.now() - 86_400_000;
    const probe = slowIgnoreProbe();
    expect(await scanSourceWrites(tree('build'), quiet)).toEqual(OUT_OF_TIME);
    probe.mockClear();
    expect(await scanSourceWrites(tree('build', 'dist'), quiet)).toEqual(OUT_OF_TIME);
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it('still reports a recent write that it reaches after its time ran out', async () => {
    writeFileSync(join(base, 'src', 'edit.ts'), '');
    const { readdir: real } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    vi.mocked(readdir).mockImplementationOnce(async (path, options) => {
      vi.advanceTimersByTime(20_000);
      return real(path, options);
    });
    const quiet = Date.now() - 86_400_000;
    const scan = await scanSourceWrites(base, quiet);
    expect('newest' in scan && scan.newest > quiet).toBe(true);
  });

  it('gives up on a read that never answers when its time runs out, and on abort', async () => {
    const stall = () => {
      let release = () => {};
      vi.mocked(readdir).mockImplementationOnce(
        () =>
          new Promise((_, fail) => {
            release = () => fail(new Error('released'));
          }),
      );
      return async () => {
        release();
        await Promise.resolve();
      };
    };
    let release = stall();
    const scan = scanSourceWrites(base, Date.now() - 86_400_000);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await scan).toEqual(OUT_OF_TIME);
    await release();

    release = stall();
    const controller = new AbortController();
    const aborted = scanSourceWrites(join(base, 'src'), Date.now() - 86_400_000, controller.signal);
    controller.abort();
    await expect(aborted).rejects.toThrow(/abort/i);
    await release();
  });

  it('keeps a checkout whose scan ran out of time without reading its .git', async () => {
    let release = () => {};
    vi.mocked(readdir).mockImplementationOnce(
      () =>
        new Promise((_, fail) => {
          release = () => fail(new Error('released'));
        }),
    );
    const evidence = discoveredEvidence(base, {
      now: Date.now(),
      idleMs: 86_400_000,
      reads: discoveredReads(),
    });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await evidence).toEqual({ activity: [], keep: [OUT_OF_TIME.unknown] });
    expect(vi.mocked(lstat)).not.toHaveBeenCalledWith(join(base, '.git'));
    release();
    await vi.advanceTimersByTimeAsync(0);
  });

  const holdSlot = async () => {
    let release = () => {};
    const stuck = answered('/stalled-mount', () => new Promise<void>((resolve) => (release = resolve)), 10).catch(
      () => 'timed out',
    );
    await vi.advanceTimersByTimeAsync(10);
    expect(await stuck).toBe('timed out');
    return release;
  };

  it('waits within its budget for another read to free the slot, then walks', async () => {
    const release = await holdSlot();
    const quiet = Date.now() - 86_400_000;
    const scan = scanSourceWrites(base, quiet);
    await vi.advanceTimersByTimeAsync(5000);
    release();
    expect('newest' in (await scan)).toBe(true);
  });

  it('waits out a pending read once per pass: later scans of that pass give up at once, and the next pass walks', async () => {
    const release = await holdSlot();
    const other = join(base, 'other');
    mkdirSync(other);
    const busy = 'its source cannot be read while a read of /stalled-mount has not answered';
    const evidenceOf = (root: string, operation: ReturnType<typeof testContext>) =>
      discoveredEvidence(root, {
        now: Date.now(),
        idleMs: 86_400_000,
        reads: discoveredReads(operation.signal),
        operation,
      });

    const pass = testContext();
    const first = evidenceOf(base, pass);
    await vi.advanceTimersByTimeAsync(15_000);
    expect((await first).keep).toEqual([busy]);
    expect((await evidenceOf(other, pass)).keep).toEqual([busy]);

    release();
    await vi.advanceTimersByTimeAsync(0);
    const next = testContext();
    for (const root of [base, other])
      expect((await evidenceOf(root, next)).activity).toContainEqual(expect.objectContaining({ basis: 'file edit' }));
  });
});

describe('discoverCheckouts', () => {
  let base: string;
  const app = (path: string) => {
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, 'package.json'), JSON.stringify({ dependencies: { expo: '*' } }));
  };
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' });

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'stim-discovery-')));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(base, { recursive: true, force: true });
  });

  it('lists only recognised children of maintenance.managedFolders in a scoped home, writing nothing', async () => {
    vi.stubEnv('STIM_HOME', join(base, 'home'));
    const roots = join(base, 'roots');
    app(join(roots, 'app'));
    mkdirSync(join(roots, 'docs'));
    mkdirSync(join(roots, 'linked-out'));
    symlinkSync(join(roots, 'app'), join(roots, 'link'));
    const config: Config = { maintenance: { managedFolders: [roots] }, projects: {}, repos: {} };
    const found = await discoverCheckouts(config, []);
    expect(found.map(({ path, origin }) => [path, origin])).toEqual([[join(roots, 'app'), 'root']]);
    expect(existsSync(join(base, 'home'))).toBe(false);
  });

  it('recognises a folder holding the markers of a known plugin that is not installed', async () => {
    vi.stubEnv('STIM_HOME', join(base, 'home'));
    const roots = join(base, 'roots');
    mkdirSync(join(roots, 'game'), { recursive: true });
    writeFileSync(join(roots, 'game', FIXTURE_MARKER), '');
    mkdirSync(join(roots, 'docs'));
    const config: Config = { maintenance: { managedFolders: [roots] }, projects: {}, repos: {} };
    const found = await discoverCheckouts(config, []);
    expect(found.map(({ path, origin }) => [path, origin])).toEqual([[join(roots, 'game'), 'root']]);
  });

  it('lists a folder that a plugin without targets matches as one project, and not the native folders it owns', async () => {
    vi.stubEnv('STIM_HOME', join(base, 'home'));
    const plugin = join(base, 'nitro-ui');
    mkdirSync(plugin);
    writeFileSync(
      join(plugin, 'package.json'),
      JSON.stringify({
        name: 'nitro-ui',
        stimPlugin: {
          kinds: { project: 3 },
          project: {
            id: 'nitro-ui',
            name: 'NitroUI',
            markers: ['app.json'],
            packageDependencies: ['nitro-ui-core'],
            ownedDirs: ['ios', 'android'],
          },
        },
      }),
    );
    mkdirSync(join(base, 'home'));
    writeFileSync(join(base, 'home', 'config.json'), JSON.stringify({ plugins: [plugin] }));
    const roots = join(base, 'roots');
    const nitro = join(roots, 'app');
    mkdirSync(join(nitro, 'ios', 'App.xcodeproj'), { recursive: true });
    mkdirSync(join(nitro, 'android'));
    writeFileSync(join(nitro, 'ios', 'App.xcodeproj', 'project.pbxproj'), '');
    for (const name of ['settings.gradle.kts', 'gradlew']) writeFileSync(join(nitro, 'android', name), '');
    writeFileSync(
      join(nitro, 'android', 'package.json'),
      JSON.stringify({ name: 'gradle-tools', dependencies: { 'nitro-ui-core': '1.0.0' } }),
    );
    writeFileSync(join(nitro, 'android', 'app.json'), '{}');
    writeFileSync(join(nitro, 'app.json'), '{}');
    writeFileSync(join(nitro, 'package.json'), JSON.stringify({ dependencies: { 'nitro-ui-core': '1.0.0' } }));
    const config: Config = { maintenance: { managedFolders: [roots, nitro] }, projects: {}, repos: {} };

    expect(projectPluginAt(join(nitro, 'android'))).not.toBeNull();
    expect([nitro, join(nitro, 'ios'), join(nitro, 'android')].map(recognition)).toEqual([true, false, false]);
    expect((await discoverCheckouts(config, [])).map(({ path }) => path)).toEqual([nitro]);
  });

  it('starts no folder read while an earlier read is still pending, and finds the child once it settles', async () => {
    vi.stubEnv('STIM_HOME', join(base, 'home'));
    const roots = join(base, 'roots');
    app(join(roots, 'app'));
    const config: Config = { maintenance: { managedFolders: [roots] }, projects: {}, repos: {} };
    let release: (value: string) => void = () => {};
    const stuck = answered('/stalled-mount', () => new Promise<string>((resolve) => (release = resolve)), 10).catch(
      () => 'timed out',
    );
    await vi.advanceTimersByTimeAsync(10);
    expect(await stuck).toBe('timed out');

    expect(await discoverCheckouts(config, [])).toEqual([]);

    release('late');
    await vi.advanceTimersByTimeAsync(0);
    expect((await discoverCheckouts(config, [])).map(({ path }) => path)).toEqual([join(roots, 'app')]);
  });

  it('finds nothing a known repository leads to by default, and its linked worktrees, reduce only outside the managed folders but inside the home directory, and recognised neighbours with maintenance.autoDiscover on', async () => {
    vi.stubEnv('STIM_HOME', '');
    const away = realpathSync(mkdtempSync(join(tmpdir(), 'stim-discovery-away-')));
    onTestFinished(() => rmSync(away, { recursive: true, force: true }));
    Object.assign(locationRoots, { home: base, temps: [join(base, 'tmp-scratch')] });
    const repo = join(base, 'dev', 'repo');
    app(repo);
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
    const linked = join(base, 'dev', 'feature');
    const elsewhere = join(base, 'wt', 'pin');
    const scratch = join(base, 'tmp-scratch', 'agent');
    mkdirSync(join(base, 'wt'));
    mkdirSync(join(base, 'tmp-scratch'));
    git(repo, 'worktree', 'add', '-q', '-b', 'feature', linked);
    git(repo, 'worktree', 'add', '-q', '--detach', elsewhere);
    git(repo, 'worktree', 'add', '-q', '--detach', scratch);
    const shared = join(away, 'pin');
    git(repo, 'worktree', 'add', '-q', '--detach', shared);
    app(join(base, 'dev', 'neighbour'));
    mkdirSync(join(base, 'dev', 'notes'));
    const off: Config = { projects: { [repo]: {} }, repos: {} };
    expect(await discoverCheckouts(off, [repo])).toEqual([]);
    expect(await discoveredOutside(off, [repo])).toEqual([]);

    const config: Config = { ...off, maintenance: { autoDiscover: true } };
    const found = await discoverCheckouts(config, [repo]);
    expect(found.map(({ path, origin, reduceOnly }) => [path, origin, reduceOnly])).toEqual([
      [linked, 'worktree', undefined],
      [join(base, 'dev', 'neighbour'), 'sibling', undefined],
      [elsewhere, 'worktree', true],
    ]);
    expect((await discoveredOutside(config, [repo])).map(({ path }) => path).toSorted()).toEqual(
      [scratch, shared].toSorted(),
    );
    expect(
      (await targetedCheckouts(config, [repo], [elsewhere, shared])).map(({ path, reduceOnly }) => [path, reduceOnly]),
    ).toEqual([[elsewhere, true]]);
  });

  it('authorizes only requested automatic siblings and real nested worktrees without listing their parent folders', async () => {
    vi.stubEnv('STIM_HOME', '');
    const repo = join(base, 'dev', 'repo');
    app(repo);
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
    const sibling = join(base, 'dev', 'sibling');
    app(sibling);
    git(sibling, 'init', '-q', '-b', 'main');
    git(sibling, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
    const linked = join(sibling, '.worktrees', 'feature');
    git(sibling, 'worktree', 'add', '-q', '-b', 'feature', linked);
    const nested = join(sibling, 'nested-app');
    app(nested);
    const neighbour = join(base, 'dev', 'neighbour');
    app(neighbour);
    const config: Config = { projects: { [repo]: {} }, repos: {}, maintenance: { autoDiscover: true } };
    vi.mocked(readdir).mockClear();

    const found = await targetedCheckouts(config, [repo], [linked, neighbour, nested]);

    expect(found.map(({ path }) => path)).toEqual([neighbour, linked]);
    const listed = vi.mocked(readdir).mock.calls.map(([path]) => String(path));
    expect(listed).not.toContain(join(base, 'dev'));
    expect(listed).not.toContain(join(sibling, '.worktrees'));
    expect(
      (await targetedCheckouts({ ...config, maintenance: { autoDiscover: false } }, [repo], [linked, neighbour])).map(
        ({ path }) => path,
      ),
    ).toEqual([]);
  });

  it('keeps a targeted root when its native scope identity cannot be read', async () => {
    vi.stubEnv('STIM_HOME', join(base, 'home'));
    const parent = join(base, 'roots');
    const target = join(parent, 'target');
    app(target);
    vi.mocked(realpath).mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'EACCES' }));
    const config: Config = { projects: {}, repos: {}, maintenance: { managedFolders: [parent] } };

    expect(await targetedCheckouts(config, [], [target])).toEqual([]);
  });

  it('keeps targeted scope when an unrelated known registration is unreadable rather than missing', async () => {
    vi.stubEnv('STIM_HOME', join(base, 'home'));
    const parent = join(base, 'roots');
    const target = join(parent, 'target');
    const known = join(base, 'unreadable');
    app(target);
    app(known);
    vi.mocked(realpath)
      .mockResolvedValueOnce(parent)
      .mockResolvedValueOnce(target)
      .mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'EACCES' }));
    const config: Config = { projects: { [known]: {} }, repos: {}, maintenance: { managedFolders: [parent] } };

    expect(await targetedCheckouts(config, [known], [target])).toEqual([]);
    expect(vi.mocked(realpath).mock.calls.map(([path]) => path)).toEqual([parent, target, known]);
  });

  it('bounds targeted Git listing without sharing answers through unrelated worktree paths', async () => {
    vi.stubEnv('STIM_HOME', '');
    const known = join(base, 'dev', 'known');
    const target = join(base, 'dev', 'target');
    app(known);
    app(target);
    const listing = vi
      .spyOn(gitCommands, 'gitAsync')
      .mockRejectedValue(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }));
    const config: Config = { projects: { [known]: {} }, repos: {}, maintenance: { autoDiscover: true } };

    expect(await targetedCheckouts(config, [known], [target])).toEqual([]);

    expect(listing).toHaveBeenCalled();
    for (const [, args, options] of listing.mock.calls) {
      expect(args).toEqual(['worktree', 'list', '--porcelain']);
      expect(options).toEqual(expect.objectContaining({ timeoutMs: 3_000 }));
    }
    listing.mockRestore();
  });

  it('asks git once per repository in a targeted check, and again for a worktree the shared list leaves out', async () => {
    vi.stubEnv('STIM_HOME', '');
    const repo = join(base, 'dev', 'repo');
    app(repo);
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
    const [first, second, target, moved] = [
      join(base, 'dev', 'first'),
      join(base, 'dev', 'second'),
      join(base, 'dev', 'target'),
      join(base, 'dev', 'moved'),
    ];
    for (const path of [first, second, target, moved]) {
      git(repo, 'worktree', 'add', '-q', '-b', basename(path), path);
      app(path);
    }
    const away = join(base, 'dev', 'away');
    renameSync(moved, away);
    const config: Config = {
      projects: { [repo]: {}, [first]: {}, [second]: {}, [away]: {} },
      repos: {},
      maintenance: { autoDiscover: true },
    };
    const listing = vi.spyOn(gitCommands, 'gitAsync');
    const asked = [await realpath(target), await realpath(away)];

    const found = await targetedCheckouts(config, [repo], [target]);

    expect(found.map(({ path }) => path)).toEqual([target]);
    expect(listing.mock.calls.map(([cwd]) => cwd)).toEqual(asked);
    await targetedCheckouts(config, [repo], [target]);
    expect(listing.mock.calls.map(([cwd]) => cwd)).toEqual([...asked, ...asked]);
    listing.mockRestore();
  });

  it('asks git once per repository while it refreshes the marks of several unregistered worktrees', async () => {
    vi.stubEnv('STIM_HOME', '');
    vi.stubEnv('HOME', join(base, 'home'));
    vi.stubEnv('USERPROFILE', join(base, 'home'));
    const repo = join(base, 'dev', 'repo');
    app(repo);
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
    const other = join(base, 'elsewhere', 'other');
    app(other);
    git(other, 'init', '-q');
    const linked = ['first', 'second', 'third'].map((name) => join(base, 'dev', name));
    for (const path of linked) {
      git(repo, 'worktree', 'add', '-q', '-b', basename(path), path);
      app(path);
    }
    const config: Config = {
      projects: { [repo]: {}, [other]: {} },
      repos: {},
      maintenance: { autoDiscover: true },
    };
    saveConfig(config);
    const listing = vi.spyOn(gitCommands, 'gitAsync');

    await refreshKnownMarks(
      { config, known: linked, holders: [], at: Date.now(), intervalMs: 60_000, devices: [], simsFailed: false },
      testContext(),
    );

    expect(linked.map((path) => readGcMark(path)?.root)).toEqual(linked);
    const listed = listing.mock.calls.filter(([, args]) => args[0] === 'worktree').map(([cwd]) => cwd);
    expect(listed).toHaveLength(2);
    listing.mockRestore();
  });

  it('asks git itself for a registered app below a worktree root when a ceiling or a mount point can hide its repository', async () => {
    vi.stubEnv('STIM_HOME', '');
    const repo = join(base, 'dev', 'repo');
    const mobile = join(repo, 'apps', 'mobile');
    app(mobile);
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
    const marked = join(repo, '.worktrees', 'marked');
    git(repo, 'worktree', 'add', '-q', '-b', 'marked', marked);
    app(marked);
    const config: Config = { projects: { [mobile]: {} }, repos: {}, maintenance: { autoDiscover: true } };
    const check = async (env: NodeJS.ProcessEnv) =>
      (await targetedCheckouts(config, [mobile], [marked], testContext({ env }))).map(({ path }) => path);

    const listing = vi.spyOn(gitCommands, 'gitAsync');
    expect(await check(process.env)).toEqual([marked]);
    expect(listing).toHaveBeenCalledTimes(1);
    expect(await check({ ...process.env, GIT_CEILING_DIRECTORIES: await realpath(repo) })).toEqual([]);

    listing.mockClear();
    const mounted = await realpath(mobile);
    const read = vi.mocked(stat).getMockImplementation() ?? stat;
    const info = await stat(mounted);
    info.dev++;
    vi.mocked(stat).mockImplementation(async (path, options) => (path === mounted ? info : read(path, options)));
    await check(process.env);
    expect(listing).toHaveBeenCalledTimes(2);
    vi.mocked(stat).mockImplementation(read);
    listing.mockRestore();
  });

  it('reads no other worktree path when git lists the checkout itself in an open read scope', async () => {
    const repo = join(base, 'dev', 'repo');
    app(repo);
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
    const linked = join(base, 'dev', 'linked');
    const other = join(base, 'dev', 'other');
    for (const path of [linked, other]) git(repo, 'worktree', 'add', '-q', '-b', basename(path), path);
    const operation = testContext();
    const close = openGitReads(operation);
    try {
      const listed = await worktree.listWorktreesAsync(repo, { declareFor: operation });
      vi.mocked(realpath).mockClear();
      expect(await worktree.listWorktreesAsync(linked, { declareFor: operation })).toEqual(listed);
      expect(vi.mocked(realpath).mock.calls.map(([path]) => path)).not.toContain(other);
    } finally {
      close();
    }
  });

  it('does not probe an unrelated worktree from a targeted Git listing', async () => {
    vi.stubEnv('STIM_HOME', '');
    const known = join(base, 'dev', 'known');
    const target = join(base, 'dev', 'target');
    const unrelated = join(base, 'unavailable', 'worktree');
    app(known);
    app(target);
    git(known, 'init', '-q', '-b', 'main');
    git(known, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
    const paths = [await realpath(known), await realpath(target), unrelated];
    const output = paths
      .map((path) => `worktree ${path.split('\\').join('/')}\nHEAD ${'a'.repeat(40)}\nbranch refs/heads/main\n`)
      .join('\n');
    const listing = vi.spyOn(gitCommands, 'gitAsync').mockResolvedValue(output);
    vi.mocked(existsSync).mockClear();
    vi.mocked(realpathSync.native).mockClear();
    const config: Config = { projects: { [known]: {} }, repos: {}, maintenance: { autoDiscover: true } };

    expect((await targetedCheckouts(config, [known], [target])).map(({ path }) => path)).toEqual([target]);

    expect(vi.mocked(existsSync).mock.calls.map(([path]) => String(path))).not.toContain(unrelated);
    expect(vi.mocked(realpathSync.native).mock.calls.map(([path]) => String(path))).not.toContain(unrelated);
    expect(listing).toHaveBeenCalledTimes(1);
    listing.mockRestore();
  });

  it('excludes a marked ancestor covered by a registered descendant across path aliases', async (context) => {
    vi.stubEnv('STIM_HOME', join(base, 'home'));
    const folder = join(base, 'apps');
    const target = join(folder, 'mobile');
    app(target);
    mkdirSync(join(target, 'src'));
    const alias = join(base, 'APPS');
    if (!existsSync(alias)) context.skip();
    const marked = join(alias, 'mobile');
    const registered = join(marked, 'src');
    const config: Config = { projects: { [registered]: {} }, repos: {}, maintenance: { managedFolders: [alias] } };

    expect(await discoverCheckouts(config, [registered])).toEqual([]);
    expect(await targetedCheckouts(config, [registered], [marked])).toEqual([]);
  });

  it('rejects a saved nested standalone checkout after maintenance.managedFolders is broadened', async () => {
    vi.stubEnv('STIM_HOME', join(base, 'home'));
    const parent = join(base, 'roots');
    const team = join(parent, 'team');
    const nested = join(team, 'app');
    app(nested);
    const before: Config = { projects: {}, repos: {}, maintenance: { managedFolders: [team] } };
    const source = vi.spyOn(worktree, 'resolveSourceCheckoutAsync');
    expect((await targetedCheckouts(before, [], [nested])).map(({ path }) => path)).toEqual([nested]);

    expect(await targetedCheckouts({ ...before, maintenance: { managedFolders: [parent] } }, [], [nested])).toEqual([]);
    expect(source).not.toHaveBeenCalled();
    source.mockRestore();
  });

  it('keeps maintenance.managedFolders with automatic discovery off: its children and their worktrees inside it, nothing beside a known repository', async () => {
    vi.stubEnv('STIM_HOME', '');
    const commit = (cwd: string) => {
      git(cwd, 'init', '-q', '-b', 'main');
      git(cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
    };
    const roots = join(base, 'roots');
    const child = join(roots, 'child');
    app(child);
    commit(child);
    const inside = join(child, '.worktrees', 'fix');
    const outside = join(base, 'wt', 'pin');
    mkdirSync(join(base, 'wt'));
    git(child, 'worktree', 'add', '-q', '-b', 'fix', inside);
    git(child, 'worktree', 'add', '-q', '--detach', outside);
    const repo = join(base, 'dev', 'repo');
    app(repo);
    commit(repo);
    git(repo, 'worktree', 'add', '-q', '-b', 'feature', join(base, 'dev', 'feature'));
    app(join(base, 'dev', 'neighbour'));
    const config: Config = { maintenance: { managedFolders: [roots] }, projects: { [repo]: {} }, repos: {} };

    expect((await discoverCheckouts(config, [repo])).map(({ path, origin }) => [path, origin])).toEqual([
      [child, 'root'],
      [inside, 'worktree'],
    ]);
    expect((await discoveredOutside(config, [repo])).map(({ path }) => path)).toEqual([outside]);
  });

  it('keeps a root child that is a linked worktree of a repository outside the root, and none of that repository beside its main checkout, with automatic discovery off', async () => {
    vi.stubEnv('STIM_HOME', '');
    const main = join(base, 'elsewhere', 'repo');
    app(main);
    git(main, 'init', '-q', '-b', 'main');
    git(main, 'add', '-A');
    git(main, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
    const roots = join(base, 'roots');
    mkdirSync(roots);
    const child = join(roots, 'child');
    git(main, 'worktree', 'add', '-q', '-b', 'child', child);
    const near = join(main, '.worktrees', 'near');
    git(main, 'worktree', 'add', '-q', '-b', 'near', near);
    const config: Config = { maintenance: { managedFolders: [roots] }, projects: {}, repos: {} };

    expect((await discoverCheckouts(config, [])).map(({ path, origin }) => [path, origin])).toEqual([
      [child, 'worktree'],
    ]);
    expect((await discoveredOutside(config, [])).map(({ path }) => path)).toEqual([near]);
  });

  it('lists the worktree of a plain Node checkout only when asked, and no folder without git or package in a monorepo', async () => {
    vi.stubEnv('STIM_HOME', join(base, 'home'));
    const roots = join(base, 'roots');
    const cli = join(roots, 'cli');
    mkdirSync(join(cli, 'packages', 'core'), { recursive: true });
    writeFileSync(join(cli, 'package.json'), JSON.stringify({ name: 'cli' }));
    writeFileSync(join(cli, 'packages', 'core', 'package.json'), JSON.stringify({ name: 'core' }));
    git(cli, 'init', '-q', '-b', 'main');
    git(cli, 'add', '-A');
    git(cli, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
    git(cli, 'worktree', 'add', '-q', '-b', 'feature', join(roots, 'cli-feature'));
    mkdirSync(join(roots, 'lib'));
    writeFileSync(join(roots, 'lib', 'package.json'), '{}');
    const config: Config = {
      maintenance: { managedFolders: [roots, join(cli, 'packages')] },
      projects: {},
      repos: {},
    };

    expect(await discoverCheckouts(config, [])).toEqual([]);
    expect(
      (await discoverCheckouts(config, [], undefined, { nodeWorktrees: true })).map(({ path, node }) => [path, node]),
    ).toEqual([[join(roots, 'cli-feature'), 'linked']]);
    expect(await targetedCheckouts(config, [], [join(roots, 'cli-feature')])).toEqual([]);
    expect(
      (await targetedCheckouts(config, [], [join(roots, 'cli-feature')], undefined, { nodeWorktrees: true })).map(
        ({ path, node }) => [path, node],
      ),
    ).toEqual([[join(roots, 'cli-feature'), 'linked']]);
  });

  it('marks the worktrees of a Node repository through git, and never those of a repository an app leads to', async () => {
    vi.stubEnv('STIM_HOME', '');
    const commit = (cwd: string) => {
      git(cwd, 'init', '-q', '-b', 'main');
      git(cwd, 'add', '-A');
      git(cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
    };
    const repo = join(base, 'dev', 'repo');
    app(repo);
    commit(repo);
    const cli = join(base, 'dev', 'cli');
    mkdirSync(cli, { recursive: true });
    writeFileSync(join(cli, 'package.json'), JSON.stringify({ name: 'cli' }));
    commit(cli);
    const nested = join(cli, '.worktrees', 'fix');
    git(cli, 'worktree', 'add', '-q', '-b', 'fix', nested);
    mkdirSync(join(base, 'wt'));
    git(cli, 'worktree', 'add', '-q', '--detach', join(base, 'wt', 'pin'));
    const zapp = join(base, 'dev', 'zapp');
    app(zapp);
    commit(zapp);
    const old = join(base, 'dev', 'a-old');
    git(zapp, 'worktree', 'add', '-q', '-b', 'old', old);
    writeFileSync(join(old, 'package.json'), '{}');
    const config: Config = { projects: { [repo]: {} }, repos: {}, maintenance: { autoDiscover: true } };

    const found = await discoverCheckouts(config, [repo], undefined, { nodeWorktrees: true });
    expect(found.map(({ path, origin, node }) => [path, origin, node])).toEqual([
      [old, 'worktree', undefined],
      [nested, 'worktree', 'linked'],
      [zapp, 'sibling', undefined],
    ]);
    expect(await discoveredOutside(config, [repo])).toEqual([]);
  });

  it('never selects a checkout the last full scan found, with maintenance.autoDiscover on', async () => {
    vi.stubEnv('STIM_HOME', '');
    vi.stubEnv('HOME', join(base, 'home'));
    vi.stubEnv('USERPROFILE', join(base, 'home'));
    const found = join(base, 'home', 'projects', 'old-app');
    app(found);
    mkdirSync(join(base, 'home', '.stim', 'maintenance'), { recursive: true });
    writeFileSync(
      join(base, 'home', '.stim', 'maintenance', 'discovery-scan.json'),
      JSON.stringify({
        version: 2,
        completedAt: 1,
        lowScanAt: 0,
        ranAt: 1,
        durationMs: 1,
        trigger: 'weekly',
        visited: 1,
        found: [found],
        dotFolderFound: [],
        unreadable: [],
        truncated: false,
        truncation: 'none',
      }),
    );
    const config: Config = { projects: {}, repos: {}, maintenance: { autoDiscover: true } };
    expect(await discoverCheckouts(config, [], undefined, { nodeWorktrees: true })).toEqual([]);
    expect(await targetedCheckouts(config, [], [found])).toEqual([]);
  });

  it('never takes the home directory as a folder that holds known projects', async () => {
    vi.stubEnv('STIM_HOME', '');
    vi.stubEnv('HOME', join(base, 'home'));
    const repo = join(base, 'home', 'repo');
    app(repo);
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
    app(join(base, 'home', 'neighbour'));
    const config: Config = { projects: { [repo]: {} }, repos: {}, maintenance: { autoDiscover: true } };
    expect(await discoverCheckouts(config, [repo])).toEqual([]);
  });

  it('never scans macOS privacy-protected home folders as automatic sibling folders', async () => {
    vi.stubEnv('STIM_HOME', '');
    vi.stubEnv('HOME', join(base, 'home'));
    vi.stubEnv('USERPROFILE', join(base, 'home'));
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    try {
      const repo = join(base, 'home', 'Documents', 'repo');
      app(repo);
      git(repo, 'init', '-q', '-b', 'main');
      git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
      app(join(base, 'home', 'Documents', 'neighbour'));
      const config: Config = { projects: { [repo]: {} }, repos: {}, maintenance: { autoDiscover: true } };
      expect(await discoverCheckouts(config, [repo])).toEqual([]);
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform });
    }
  });

  it('still discovers children and linked worktrees inside an explicit maintenance.managedFolders entry under ~/Documents', async () => {
    vi.stubEnv('STIM_HOME', '');
    vi.stubEnv('HOME', join(base, 'home'));
    vi.stubEnv('USERPROFILE', join(base, 'home'));
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    try {
      const managed = join(base, 'home', 'Documents', 'managed');
      const repo = join(base, 'home', 'Developer', 'repo');
      app(repo);
      git(repo, 'init', '-q', '-b', 'main');
      git(repo, 'add', '-A');
      git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
      const nestedWt = join(managed, 'nested', 'wt');
      mkdirSync(join(managed, 'nested'), { recursive: true });
      git(repo, 'worktree', 'add', '-q', '-b', 'nested', nestedWt);
      const child = join(managed, 'direct-app');
      app(child);
      const unmanagedWt = join(base, 'home', 'Documents', 'unmanaged-wt');
      git(repo, 'worktree', 'add', '-q', '-b', 'unmanaged', unmanagedWt);
      const config: Config = {
        projects: { [repo]: {} },
        repos: {},
        maintenance: { autoDiscover: true, managedFolders: [managed] },
      };

      expect((await discoverCheckouts(config, [repo])).map(({ path }) => path)).toEqual([child, nestedWt].toSorted());
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform });
    }
  });
});
