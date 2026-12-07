import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { daemonClaimRoot, legacyDaemonSocket, UPGRADE_GUIDE_URL } from '@stim-cli/core/state';
import { readClaimSet, releaseClaim, tryAcquireClaim } from '../ownership-claim.ts';
import { runCli } from '../cli/define-op.ts';
import engineOp from '../commands/engine.ts';
import { getExecutor, resetExecutor, setExecutor } from '../exec.ts';
import { upsertProject } from '../workspace/config.ts';
import { checkForUpdate, doctorDueReason, guideStatus, recordDoctorCheck, updateCacheFile } from '../guide-status.ts';

const NOW = new Date('2026-09-18T12:00:00Z');
const DAY = 24 * 60 * 60 * 1000;

let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'stim-guide-status-'));
  process.env.STIM_HOME = home;
  process.env.STIM_ENGINE_ROOT = join(home, 'engine');
  delete process.env.STIM_NO_UPDATE_CHECK;
});

afterEach(() => {
  delete process.env.STIM_HOME;
  delete process.env.STIM_ENGINE_ROOT;
  delete process.env.STIM_NO_UPDATE_CHECK;
  rmSync(home, { recursive: true, force: true });
});

function appRoot(): string {
  const root = join(home, 'app');
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { 'react-native': '*' } }));
  return root;
}

test('doctorDueReason: never run, stale, other version, or fresh', () => {
  expect(doctorDueReason(undefined, '1.4.0', NOW)).toBe('never run');
  const eightDays = { at: new Date(NOW.getTime() - 8 * DAY).toISOString(), version: '1.4.0' };
  expect(doctorDueReason(eightDays, '1.4.0', NOW)).toBe('last run 8 days ago');
  const older = { at: NOW.toISOString(), version: '1.3.0' };
  expect(doctorDueReason(older, '1.4.0', NOW)).toBe('last run with stim 1.3.0');
  const fresh = { at: new Date(NOW.getTime() - 6 * DAY).toISOString(), version: '1.4.0' };
  expect(doctorDueReason(fresh, '1.4.0', NOW)).toBe(null);
  expect(doctorDueReason({ at: 'garbage', version: '1.4.0' }, '1.4.0', NOW)).toBe('never run');
});

test('explicit doctor recording keeps lock contention cancellable without changing state', async () => {
  const root = appRoot();
  const lock = join(home, 'config.lock');
  const held = tryAcquireClaim({ root: `${lock}.claims`, mode: 'exclusive' }).acquired;
  if (!held) throw new Error('Could not acquire fixture claim.');
  const controller = new AbortController();
  let ticked = false;
  const timer = setTimeout(() => {
    ticked = true;
    controller.abort();
  }, 10);
  try {
    const recorded = recordDoctorCheck(root, 'ios', '1.4.0', controller.signal).then(
      () => null,
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(10);
    expect(await recorded).toMatchObject({
      name: 'AbortError',
    });
    expect(ticked).toBe(true);
    expect(existsSync(join(home, 'config.json'))).toBe(false);
    expect(readClaimSet(`${lock}.claims`).live).toHaveLength(1);
  } finally {
    clearTimeout(timer);
    controller.abort();
    releaseClaim(held);
  }
}, 20_000);

function fakeFetch(version: string | null) {
  const calls: string[] = [];
  const fetch: typeof globalThis.fetch = async (url) => {
    calls.push(String(url));
    if (version === null) throw new Error('offline');
    return { ok: true, json: async () => ({ version }) } as Response;
  };
  return { fetch, calls };
}

test('guideStatus reads the project at cwd and skips doctor lines outside a project', async () => {
  const root = appRoot();
  writeFileSync(join(home, 'not-a-project'), '');
  upsertProject(root, { doctorRuns: { ios: { at: NOW.toISOString(), version: '1.4.0' } } });
  const { fetch } = fakeFetch('1.4.0');
  const inProject = await guideStatus({ projectRoot: root, running: '1.4.0', now: NOW, fetch });
  expect(inProject).toContain('Doctor is due for android (never run).');
  expect(inProject).not.toContain('ios');
  const outside = await guideStatus({ projectRoot: null, running: '1.4.0', now: NOW, fetch });
  expect(outside).toBe(null);
  const notApp = join(home, 'monorepo');
  mkdirSync(notApp);
  writeFileSync(join(notApp, 'package.json'), JSON.stringify({ name: 'monorepo' }));
  expect(await guideStatus({ projectRoot: notApp, running: '1.4.0', now: NOW, fetch })).toBe(null);
});

test('guideStatus asks for one platform at a time when both are due', async () => {
  const { fetch } = fakeFetch('1.4.0');
  const status = await guideStatus({ projectRoot: appRoot(), running: '1.4.0', now: NOW, fetch });
  expect(status).toContain(
    'Run before native work, for the platform you build:\n    stim doctor --platform ios\n    stim doctor --platform android',
  );
});

function linkedWorktreeApp(): { main: string; worktree: string } {
  const repo = join(home, 'repo');
  const main = join(repo, 'apps', 'app');
  mkdirSync(main, { recursive: true });
  writeFileSync(join(main, 'package.json'), JSON.stringify({ dependencies: { 'react-native': '*' } }));
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('commit', '-q', '-m', 'init');
  git('worktree', 'add', '-q', '-b', 'feature', join(home, 'feature'));
  return { main: realpathSync.native(main), worktree: realpathSync.native(join(home, 'feature', 'apps', 'app')) };
}

const run = (version: string, daysAgo = 0) => ({
  at: new Date(NOW.getTime() - daysAgo * DAY).toISOString(),
  version,
});

test.each([
  { name: 'a current run', main: run('1.4.0'), own: undefined, due: null },
  { name: 'a stale run', main: run('1.3.0'), own: undefined, due: 'last run with stim 1.3.0' },
  { name: 'a newer stale run while its own run is current', main: run('1.3.0'), own: run('1.4.0', 1), due: null },
])('guideStatus in a linked worktree whose main checkout has $name', async ({ main, own, due }) => {
  const app = linkedWorktreeApp();
  if (main) upsertProject(app.main, { doctorRuns: { ios: main, android: main } });
  if (own) upsertProject(app.worktree, { doctorRuns: { ios: own, android: own } });
  const { fetch } = fakeFetch('1.4.0');
  const status = await guideStatus({ projectRoot: app.worktree, running: '1.4.0', now: NOW, fetch });
  expect(status?.match(/Doctor is due for ios \((.+?)\)/)?.[1] ?? null).toBe(due);
});

test('guideStatus in a worktree of a bare repository takes doctor from the worktree on its HEAD branch', async () => {
  const seed = join(home, 'seed');
  mkdirSync(join(seed, 'apps', 'app'), { recursive: true });
  writeFileSync(join(seed, 'apps', 'app', 'package.json'), JSON.stringify({ dependencies: { 'react-native': '*' } }));
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { stdio: 'ignore' });
  git(seed, 'init', '-q', '-b', 'main');
  git(seed, 'add', '.');
  git(seed, 'commit', '-q', '-m', 'init');
  const bare = join(home, 'repo.git');
  execFileSync('git', ['clone', '-q', '--bare', seed, bare], { stdio: 'ignore' });
  git(bare, 'worktree', 'add', '-q', join(home, 'main'), 'main');
  git(bare, 'worktree', 'add', '-q', '-b', 'feature', join(home, 'feature'));
  const app = (name: string) => realpathSync.native(join(home, name, 'apps', 'app'));
  upsertProject(app('main'), { doctorRuns: { ios: run('1.4.0'), android: run('1.4.0') } });
  const { fetch } = fakeFetch('1.4.0');
  expect(await guideStatus({ projectRoot: app('feature'), running: '1.4.0', now: NOW, fetch })).toBe(null);
});

test('guideStatus in a linked worktree keeps its own older-major doctor run as an upgrade leftover', async () => {
  const app = linkedWorktreeApp();
  upsertProject(app.main, { doctorRuns: { ios: run('2.0.0'), android: run('2.0.0') } });
  upsertProject(app.worktree, { doctorRuns: { ios: run('1.40.0', 1) } });
  const { fetch } = fakeFetch('2.0.0');
  const status = await guideStatus({ projectRoot: app.worktree, running: '2.0.0', now: NOW, fetch });
  expect(status).not.toContain('Doctor is due');
  expect(status).toContain('doctor last ran with stim 1.40.0');
});

test.each<[string, unknown, string | undefined, boolean]>([
  ['the committed setting', true, undefined, false],
  ['STIM_NO_UPDATE_CHECK=1', undefined, '1', false],
  ['STIM_NO_UPDATE_CHECK=0, which any value turns off', undefined, '0', false],
  ['a committed false', false, undefined, true],
])('guideStatus honors updateCheck.disabled from %s', async (_name, committed, variable, checks) => {
  const root = appRoot();
  upsertProject(root, { doctorRuns: { ios: run('1.4.0'), android: run('1.4.0') } });
  if (committed !== undefined)
    writeFileSync(join(root, '.stim.json'), JSON.stringify({ updateCheck: { disabled: committed } }));
  if (variable !== undefined) process.env.STIM_NO_UPDATE_CHECK = variable;
  const registry = fakeFetch('1.5.0');
  const status = await guideStatus({ projectRoot: root, running: '1.4.0', now: NOW, fetch: registry.fetch });
  expect(registry.calls.length > 0).toBe(checks);
  expect(status?.includes('stim 1.5.0 is available') ?? false).toBe(checks);
});

test('guideStatus in a nested app honors updateCheck.disabled in the repository root .stim.json', async () => {
  const app = linkedWorktreeApp();
  writeFileSync(join(home, 'feature', '.stim.json'), JSON.stringify({ updateCheck: { disabled: true } }));
  upsertProject(app.worktree, { doctorRuns: { ios: run('1.4.0'), android: run('1.4.0') } });
  const registry = fakeFetch('1.5.0');
  expect(await guideStatus({ projectRoot: app.worktree, running: '1.4.0', now: NOW, fetch: registry.fetch })).toBe(
    null,
  );
  expect(registry.calls).toEqual([]);
});

test('guideStatus honors a committed updateCheck.disabled when the machine config does not parse', async () => {
  const root = appRoot();
  writeFileSync(join(root, '.stim.json'), JSON.stringify({ updateCheck: { disabled: true } }));
  writeFileSync(join(home, 'config.json'), '{not json');
  const registry = fakeFetch('1.5.0');
  await guideStatus({ projectRoot: root, running: '1.4.0', now: NOW, fetch: registry.fetch });
  expect(registry.calls).toEqual([]);
});

test('checkForUpdate treats an error status or a body without a version as no answer', async () => {
  for (const response of [
    { ok: false, json: async () => ({ version: '9.0.0' }) },
    { ok: true, json: async () => ({ error: 'not found' }) },
    {
      ok: true,
      json: async () => {
        throw new SyntaxError('bad json');
      },
    },
  ]) {
    rmSync(updateCacheFile(), { force: true });
    const fetch: typeof globalThis.fetch = async () => response as Response;
    expect(await checkForUpdate('1.4.0', { now: NOW, fetch })).toBe(null);
    expect(JSON.parse(readFileSync(updateCacheFile(), 'utf-8'))).toEqual({
      checkedAt: NOW.toISOString(),
      latest: null,
    });
  }
});

test('guideStatus skips the doctor lines when the config is corrupt instead of refusing the guide', async () => {
  const root = appRoot();
  writeFileSync(join(home, 'config.json'), '{not json');
  const { fetch } = fakeFetch('1.5.0');
  const status = await guideStatus({ projectRoot: root, running: '1.4.0', now: NOW, fetch });
  expect(status).toContain('stim 1.5.0 is available (running 1.4.0):  npm install -g stim@latest');
  expect(status).not.toContain('Doctor');
});

test.each<[string, string, unknown, RegExp, boolean]>([
  ['the unset default', '2.5.0', undefined, /stim 2\.5\.0 is available on public npm .* Manual updates follow/, true],
  ['engine.autoUpdate on', '2.5.0', 'on', /stim 2\.5\.0 is available on public npm .* Manual updates follow/, false],
  [
    'a new major',
    '3.0.0',
    undefined,
    /stim 3\.0\.0 is available on public npm .* A new major requires a manual update/,
    false,
  ],
])(
  'with an engine installed, guideStatus describes update options under %s',
  async (_name, latest, setting, line, hint) => {
    mkdirSync(join(home, 'engine'));
    writeFileSync(
      join(home, 'engine', 'current.json'),
      JSON.stringify({ format: 1, version: '2.4.0', dir: 'aaaaaaaaaaaa' }),
    );
    if (setting) writeFileSync(join(home, 'config.json'), JSON.stringify({ engine: { autoUpdate: setting } }));
    const status = await guideStatus({ projectRoot: null, running: '2.4.0', now: NOW, fetch: fakeFetch(latest).fetch });
    expect(status).toMatch(line);
    expect(status?.includes('Set engine.autoUpdate to on')).toBe(hint);
    expect(status).not.toContain('stim engine update');
    expect(status).not.toContain('stim settings set');
  },
);

test('an engine pinned to a checkout by stim engine use gets one pin line instead of the npm update hint, without the update command when update checks are off', async () => {
  mkdirSync(join(home, 'engine'));
  const pinReason = 'set by stim engine use /src/stim/packages/stim-cli';
  writeFileSync(
    join(home, 'engine', 'current.json'),
    JSON.stringify({ format: 1, version: '2.4.0', dir: 'aaaaaaaaaaaa', pinned: true, pinReason }),
  );
  const status = await guideStatus({ projectRoot: null, running: '2.4.0', now: NOW, fetch: fakeFetch('2.5.0').fetch });
  expect(status).toContain(
    `The engine is pinned at 2.4.0 (${pinReason}); stim engine update returns it to the latest channel.`,
  );
  expect(status).not.toContain('is available');

  const quiet = await guideStatus({
    projectRoot: null,
    running: '2.4.0',
    now: NOW,
    fetch: fakeFetch('2.5.0').fetch,
    env: { ...process.env, STIM_NO_UPDATE_CHECK: '1' },
  });
  expect(quiet).toContain(`The engine is pinned at 2.4.0 (${pinReason}).`);
  expect(quiet).not.toContain('stim engine update');
});

test('an engine pinned to a version by stim engine use keeps the npm update hint', async () => {
  mkdirSync(join(home, 'engine'));
  writeFileSync(
    join(home, 'engine', 'current.json'),
    JSON.stringify({
      format: 1,
      version: '2.4.0',
      dir: 'aaaaaaaaaaaa',
      pinned: true,
      pinReason: 'set by stim engine use 2.4.0',
    }),
  );
  const status = await guideStatus({ projectRoot: null, running: '2.4.0', now: NOW, fetch: fakeFetch('2.5.0').fetch });
  expect(status).toContain('stim 2.5.0 is available on public npm');
  expect(status).not.toContain('The engine is pinned');
});

test('a next engine discovers and caches a same-major release for offline engine status', async () => {
  const running = '2.2.0-rc.1';
  const next = '2.2.0-rc.2';
  const engineRoot = join(home, 'engine');
  mkdirSync(engineRoot);
  writeFileSync(
    join(engineRoot, 'current.json'),
    JSON.stringify({ format: 1, version: running, dir: 'aaaaaaaaaaaa', channel: 'next' }),
  );
  writeFileSync(updateCacheFile(), JSON.stringify({ checkedAt: NOW.toISOString(), latest: '2.1.0' }));
  const executor = getExecutor();
  const commands: string[] = [];
  setExecutor({
    ...executor,
    runFileAsync: (command, args, options) => {
      commands.push(command);
      if (command === 'npm') throw new Error('unexpected npm invocation');
      return executor.runFileAsync(command, args, options);
    },
  });
  onTestFinished(resetExecutor);
  const registry = fakeFetch(next);
  const options = { projectRoot: null, running, now: NOW, fetch: registry.fetch };
  const first = await guideStatus(options);
  expect(first).toContain(`stim ${next} is available on public npm (running ${running})`);
  expect(first).toContain('Set engine.autoUpdate to on');
  expect(await guideStatus(options)).toBe(first);
  expect(registry.calls).toEqual(['https://registry.npmjs.org/stim/next']);

  const fetch = vi.fn<typeof globalThis.fetch>(() => {
    throw new Error('offline');
  });
  vi.stubGlobal('fetch', fetch);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());
  await runCli(engineOp, ['status'], { version: running });
  expect(log).toHaveBeenCalledWith(
    expect.stringContaining(`stim ${next} is available on public npm (running ${running})`),
  );
  expect(fetch).not.toHaveBeenCalled();
  expect(commands).not.toContain('npm');
});

test.each([
  [true, '2.3.0-next.1', 'stim 2.4.0 is available on latest'],
  [false, '2.3.0-next.1', 'stim 3.0.0-next.1 is available on public npm'],
  [undefined, '2.3.0-next.1', 'stim 3.0.0-next.1 is available on public npm'],
])(
  'guide and engine status reconcile tip observations (stimd public: %s, tip: %s)',
  async (publicRegistry, daemonVersion, hint) => {
    const running = '2.4.0-next.1';
    const engineRoot = join(home, 'engine');
    mkdirSync(engineRoot);
    writeFileSync(
      join(engineRoot, 'current.json'),
      JSON.stringify({ format: 1, version: running, dir: 'aaaaaaaaaaaa', channel: 'next' }),
    );
    const checkedAt = new Date(NOW.getTime() - DAY / 2).toISOString();
    writeFileSync(updateCacheFile(), JSON.stringify({ checkedAt, latest: '2.4.0' }));
    writeFileSync(updateCacheFile('next'), JSON.stringify({ checkedAt, next: '3.0.0-next.1' }));
    writeFileSync(
      join(engineRoot, 'update-check.json'),
      JSON.stringify({
        format: 1,
        channel: 'next',
        version: daemonVersion,
        observedAt: NOW.toISOString(),
        publicRegistry,
      }),
    );
    const registry = fakeFetch(null);
    const guide = await guideStatus({ projectRoot: null, running, now: NOW, fetch: registry.fetch });
    expect(registry.calls).toEqual([]);
    const stale = publicRegistry ? /3\.0\.0/ : /available on latest/;
    expect(guide).toContain(hint);
    expect(guide).not.toMatch(stale);
    expect(guide?.includes('stim engine update')).toBe(false);
    expect(guide).not.toContain('stim settings set engine.autoUpdate');

    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    onTestFinished(() => log.mockRestore());
    await runCli(engineOp, ['status'], { version: running });
    expect(log).toHaveBeenCalledWith(expect.stringContaining(hint));
    expect(log).not.toHaveBeenCalledWith(expect.stringMatching(stale));
    expect(log.mock.calls.flat().some((line) => String(line).includes('stim engine update'))).toBe(false);
  },
);

test('a failed overlapping registry lookup keeps the successful observation', async () => {
  let finish!: (response: Response) => void;
  const response = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  const pending = checkForUpdate('2.4.0', { now: NOW, fetch: () => response });
  const later = new Date(NOW.getTime() + 1000);
  await checkForUpdate('2.4.0', { now: later, fetch: fakeFetch('2.3.0').fetch });
  finish(new Response(null, { status: 503 }));
  await pending;
  expect(JSON.parse(readFileSync(updateCacheFile(), 'utf8'))).toEqual({
    checkedAt: later.toISOString(),
    latest: '2.3.0',
    observedAt: later.toISOString(),
  });
});

test('engine status uses a newer guide observation even when its channel tip is older than the engine', async () => {
  const running = '2.4.0';
  const engineRoot = join(home, 'engine');
  mkdirSync(engineRoot);
  writeFileSync(
    join(engineRoot, 'current.json'),
    JSON.stringify({ format: 1, version: running, dir: 'aaaaaaaaaaaa', channel: 'latest' }),
  );
  writeFileSync(
    join(engineRoot, 'update-check.json'),
    JSON.stringify({
      format: 1,
      channel: 'latest',
      newerMajor: '3.0.0',
      at: new Date(NOW.getTime() - DAY).toISOString(),
    }),
  );
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  onTestFinished(() => log.mockRestore());
  await runCli(engineOp, ['status'], { version: running });
  expect(log).toHaveBeenCalledWith(expect.stringContaining('stim 3.0.0 is available according to stimd'));

  await guideStatus({ projectRoot: null, running, now: NOW, fetch: fakeFetch('2.3.0').fetch });
  log.mockClear();
  await runCli(engineOp, ['status'], { version: running });
  expect(log).not.toHaveBeenCalledWith(expect.stringContaining('stim 3.0.0'));

  await guideStatus({
    projectRoot: null,
    running,
    now: new Date(NOW.getTime() + 2 * DAY),
    fetch: fakeFetch(null).fetch,
  });
  log.mockClear();
  await runCli(engineOp, ['status'], { version: running });
  expect(log).not.toHaveBeenCalledWith(expect.stringContaining('stim 3.0.0'));
});

test.skipIf(process.platform !== 'darwin')(
  'engine status offers Host update opt-in without a managed engine',
  async () => {
    vi.stubEnv('HOME', home);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const contents = join(home, 'Applications', 'Stim Host.app', 'Contents');
    mkdirSync(contents, { recursive: true });
    writeFileSync(
      join(contents, 'Info.plist'),
      '<plist><dict><key>CFBundleIdentifier</key><string>dev.stim.host</string><key>CFBundleShortVersionString</key><string>0.0.1</string></dict></plist>',
    );
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    onTestFinished(() => log.mockRestore());
    await runCli(engineOp, ['status'], { version: '2.4.0' });
    expect(log).toHaveBeenCalledWith(expect.stringContaining('No engine is installed'));
    expect(log).toHaveBeenCalledWith(
      expect.stringMatching(/Stim Host 0\.0\.1 .* after {2}stim settings set engine\.autoUpdate on --scope machine/),
    );
    log.mockClear();
    await runCli(engineOp, ['status', '--json'], { version: '2.4.0' });
    expect(log.mock.calls).toEqual([
      [
        JSON.stringify({
          root: join(home, 'engine'),
          current: null,
          previous: null,
          staged: null,
          installed: [],
          bad: [],
          schemas: { build: 1 },
        }),
      ],
    ]);
  },
);

test.each(['2.2.0', '3.0.0'])(
  'guideStatus reports a latest release (%s) to a next engine without commands',
  async (latest) => {
    mkdirSync(join(home, 'engine'));
    writeFileSync(
      join(home, 'engine', 'current.json'),
      JSON.stringify({ format: 1, version: '2.2.0-rc.1', dir: 'aaaaaaaaaaaa', channel: 'next' }),
    );
    const status = await guideStatus({
      projectRoot: null,
      running: '2.2.0-rc.1',
      now: NOW,
      fetch: async (url) =>
        new Response(JSON.stringify({ version: String(url).endsWith('/latest') ? latest : '2.2.0-rc.1' })),
    });
    expect(status).toContain(`stim ${latest} is available on latest`);
    expect(status).toContain('the engine follows next');
    expect(status).not.toMatch(/stim engine (?:use|update)|stim settings set engine\.autoUpdate/);
  },
);

test('guideStatus sends a home and project an earlier Stim left to the migration guide until they are migrated', async () => {
  const root = appRoot();
  const manifest = (stim: string, extra: Record<string, string> = {}) =>
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ dependencies: { 'react-native': '*' }, devDependencies: { stim, ...extra } }),
    );
  manifest('^1.40.0', { '@stim-cli/metro': '1.40.0', '@stim-cli/cache-s3': '^2.0.0' });
  upsertProject(root, { doctorRuns: { ios: { at: NOW.toISOString(), version: '1.40.0' } } });
  const configFile = join(home, 'config.json');
  const config = JSON.parse(readFileSync(configFile, 'utf-8'));
  writeFileSync(configFile, JSON.stringify({ ...config, maintenance: { mode: 'off' } }));
  const claim = tryAcquireClaim({
    root: daemonClaimRoot(),
    mode: 'exclusive',
    label: 'other',
    details: { mode: 'on' },
  }).acquired;
  if (!claim) throw new Error('Could not acquire fixture claim.');
  onTestFinished(() => {
    releaseClaim(claim);
  });
  const { fetch } = fakeFetch('2.0.0');
  const env = { ...process.env, STIM_MAINTENANCE: 'off' };

  const upgraded = await guideStatus({ projectRoot: root, running: '2.0.0', env, now: NOW, fetch });
  expect(upgraded).toContain(`Before other work, follow:  ${UPGRADE_GUIDE_URL}`);
  for (const item of [
    'maintenance.mode',
    'STIM_MAINTENANCE',
    `pid ${process.pid}`,
    'stim ^1.40.0',
    '@stim-cli/metro',
    'doctor last ran with stim 1.40.0',
  ])
    expect(upgraded).toContain(item);
  expect(upgraded).not.toContain('cache-s3');

  releaseClaim(claim);
  const verified = tryAcquireClaim({
    root: daemonClaimRoot(),
    mode: 'exclusive',
    label: 'stim-daemon',
    details: { socket: legacyDaemonSocket(), mode: 'on' },
  }).acquired;
  if (!verified) throw new Error('Could not acquire fixture claim.');
  const stoppedByStimd = await guideStatus({ projectRoot: root, running: '2.0.0', env, now: NOW, fetch });
  releaseClaim(verified);
  expect(stoppedByStimd).not.toContain(`pid ${process.pid}`);
  writeFileSync(configFile, JSON.stringify(config));
  manifest('^2.0.0', { '@stim-cli/core': 'workspace:^' });
  upsertProject(root, { doctorRuns: { ios: { at: NOW.toISOString(), version: '2.0.0' } } });
  const migrated = await guideStatus({ projectRoot: root, running: '2.0.0', env: process.env, now: NOW, fetch });
  expect(migrated ?? '').not.toContain(UPGRADE_GUIDE_URL);
});

test.skipIf(process.platform === 'win32')(
  'guideStatus names a service whose job runs a 1.x stim-server script, not one a 2.0 Stim installed without an engine',
  async () => {
    const runHome = process.env.HOME;
    process.env.HOME = join(home, 'user');
    onTestFinished(() => {
      process.env.HOME = runHome;
    });
    const launchAgents = join(homedir(), 'Library', 'LaunchAgents');
    const units = join(homedir(), '.config', 'systemd', 'user');
    mkdirSync(launchAgents, { recursive: true });
    mkdirSync(units, { recursive: true });
    const plist = (label: string, script: string) =>
      `<plist version="1.0"><dict><key>Label</key><string>${label}</string><key>ProgramArguments</key><array><string>/usr/local/bin/node</string><string>${script}</string><string>--port</string><string>7788</string></array><key>StandardOutPath</key><string>/Users/me/Library/Logs/Stim/${label}.log</string></dict></plist>`;
    const unit = (label: string, script: string) =>
      `[Service]\nExecStart=/usr/bin/node ${script} --port 7788\nEnvironment=STIM_SERVICE_LABEL=${label}\n`;
    const old =
      '/Users/me/Library/Application Support/Stim/services/old/versions/1.40.0/node_modules/@stim-cli/server/dist/stim-server.mjs';
    writeFileSync(join(launchAgents, 'old.plist'), plist('old', old));
    writeFileSync(
      join(launchAgents, 'dev.stim-server.plist'),
      plist('dev.stim-server', '/usr/local/lib/node_modules/stim/bin/stim.mjs'),
    );
    writeFileSync(join(units, 'old.service'), unit('old', '/home/me/.npm-global/bin/stim-server'));
    writeFileSync(
      join(units, 'dev.stim-server.service'),
      unit('dev.stim-server', '/home/me/.npm-global/lib/node_modules/stim/bin/stim.mjs'),
    );
    const { fetch } = fakeFetch('2.0.0');
    const status = await guideStatus({
      projectRoot: null,
      cwd: home,
      running: '2.0.0',
      env: process.env,
      now: NOW,
      fetch,
    });
    expect(status).toContain('a service installed by an earlier Stim (old)');
    expect(status).toContain(UPGRADE_GUIDE_URL);

    rmSync(join(launchAgents, 'old.plist'));
    rmSync(join(units, 'old.service'));
    const current = await guideStatus({
      projectRoot: null,
      cwd: home,
      running: '2.0.0',
      env: process.env,
      now: NOW,
      fetch,
    });
    expect(current ?? '').not.toContain(UPGRADE_GUIDE_URL);
  },
);

test.each([
  ['1', true],
  ['^1.40.0', true],
  ['>=1.40.0', false],
  ['^1.40.0 || ^2.0.0', false],
  ['^1.40.0 || >= 2.0.0', false],
  ['>= 1.40.0 < 2.0.0', true],
  ['^1.40.0 || github:org/stim', false],
  ['latest', false],
])('guideStatus reads a stim %s pin as left on 1.x: %s', async (range, pinned) => {
  const root = appRoot();
  writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { 'react-native': '*', stim: range } }));
  const { fetch } = fakeFetch('2.0.0');
  const status = await guideStatus({ projectRoot: root, running: '2.0.0', env: process.env, now: NOW, fetch });
  expect((status ?? '').includes(`stim ${range}`)).toBe(pinned);
});

test('guideStatus names a retired export that 2.0 ignores without a refusal', async () => {
  const { fetch } = fakeFetch('2.0.0');
  const env = { ...process.env, STIM_REMOTE_BUILD_MODE: 'force' };
  const status = await guideStatus({ projectRoot: null, cwd: home, running: '2.0.0', env, now: NOW, fetch });
  expect(status).toContain('STIM_REMOTE_BUILD_MODE');
  expect(status).toContain(UPGRADE_GUIDE_URL);
});

test('guideStatus leaves an unknown key that no Stim 1.x read to stim settings and doctor', async () => {
  const { fetch } = fakeFetch('2.0.0');
  writeFileSync(join(home, 'config.json'), JSON.stringify({ web: { viewprt: 'phone' } }));
  const status = await guideStatus({
    projectRoot: null,
    cwd: home,
    running: '2.0.0',
    env: process.env,
    now: NOW,
    fetch,
  });
  expect(status ?? '').not.toContain(UPGRADE_GUIDE_URL);
});

test('guideStatus leaves a stim range with a prerelease bound unflagged', async () => {
  const root = appRoot();
  const range = '>=1.40.0 <2.0.0-rc.2';
  writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { 'react-native': '*', stim: range } }));
  const { fetch } = fakeFetch('2.0.0-rc.1');
  const status = await guideStatus({ projectRoot: root, running: '2.0.0-rc.1', env: process.env, now: NOW, fetch });
  expect(status ?? '').not.toContain(`stim ${range}`);
});
