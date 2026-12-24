import { assert } from 'vitest';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import * as buildLocks from '../engine/build-lock.ts';
import { getExecutor, resetExecutor, setExecutor } from '../exec.ts';
import {
  cleanToolCache,
  onShortVolume,
  planToolCaches,
  reportedCaches,
  surveyToolCaches,
  type ToolCache,
} from '../stimd/passes/unowned.ts';

const npm: ToolCache = {
  tool: 'npm',
  label: 'npm cache',
  paths: ['/nonexistent/stim-test/.npm'],
  command: ['npm', 'cache', 'clean', '--force'],
  running: /(^|[\s/])(npm|npx)(\s|$)|npm-cli\.js/,
};

test.each([
  { name: 'a cache on another volume than the critical one stays', short: new Set([1]), acts: false },
  { name: 'a cache on the critical volume goes', short: new Set([2]), acts: true },
  { name: '--pressure critical treats every volume as short', short: null, acts: true },
])('$name', ({ short, acts }) => {
  expect(onShortVolume(['/Volumes/other/.npm'], short, () => 2)).toBe(acts);
});

test.each([
  { name: 'a running install keeps its cache', lines: ['/usr/local/bin/node /usr/lib/npm-cli.js install'], kept: true },
  { name: 'unrelated processes do not', lines: ['/bin/zsh', '/usr/local/bin/node server.js'], kept: false },
  { name: 'processes that cannot be listed keep it', lines: null, kept: true },
])('$name', ({ lines, kept }) => {
  const [plan] = planToolCaches([npm], lines, new Map([[npm, 1024]]));
  expect(plan?.kept !== null).toBe(kept);
});

describe('cleaning a tool cache', () => {
  const calls: string[][] = [];
  let ps = '';
  let kilobytes = 0;
  let root = '';
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'stim-tool-caches-')));
    mkdirSync(join(root, '.npm', '_cacache'), { recursive: true });
    vi.stubEnv('npm_config_cache', join(root, '.npm'));
    calls.length = 0;
    kilobytes = 8;
    ps = `${process.pid} 1 node vitest\n`;
    setExecutor({
      ...getExecutor(),
      runFileAsync: async (file, args) => {
        calls.push([file, ...args]);
        return file === 'du' ? `${kilobytes}\t${root}\n` : '';
      },
      runFileQuietAsync: async (file, args) =>
        file === 'ps'
          ? args.includes('pid=,ppid=,args=')
            ? ps
            : ps.replace(/^(\d+) \d+ /gm, '$1 ')
          : file === 'lsof'
            ? `p${process.pid}\nn/\n`
            : null,
      findExecutable: (name) => (name === 'npm' ? '/usr/local/bin/npm' : null),
    });
  });
  afterEach(() => {
    resetExecutor();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  test('runs npm cache clean --force only when acting, on the _cacache it empties in the cache npm_config_cache names', async () => {
    const [plan] = await surveyToolCaches();
    expect(plan?.cache.paths).toEqual([join(root, '.npm', '_cacache')]);
    if (!plan) return;
    expect((await cleanToolCache(plan, false)).outcome).toBe('would');
    expect(calls.filter(([file]) => file === 'npm')).toEqual([]);
    expect((await cleanToolCache(plan, true)).outcome).toBe('done');
    expect(calls.filter(([file]) => file === 'npm')).toEqual([['npm', 'cache', 'clean', '--force']]);
  });

  test('removes the npx folders no process runs from while npm exec keeps the npm cache', async () => {
    const npx = join(root, '.npm', '_npx');
    mkdirSync(join(npx, 'a1', 'node_modules', '.bin'), { recursive: true });
    mkdirSync(join(npx, 'b2', 'node_modules'), { recursive: true });
    ps += `4242 1 npm exec @scope/mcp@latest\n4243 4242 sh -c mcp\n4244 4243 node ${join(npx, 'a1', 'node_modules', '.bin', 'mcp')}\n`;
    const plans = await surveyToolCaches();
    expect(plans.find(({ cache }) => cache.tool === 'npm')?.kept).toContain('npm exec');
    const plan = plans.find(({ cache }) => cache.tool === 'npx');
    assert(plan);
    expect(plan).toMatchObject({ kept: null, cache: { paths: [join(npx, 'b2')] } });
    expect((await cleanToolCache(plan, true)).outcome).toBe('done');
    expect(readdirSync(npx)).toEqual(['a1']);
  });

  test('keeps the npx folders when a process starts from one of them after the plan', async () => {
    const folder = join(root, '.npm', '_npx', 'b2');
    mkdirSync(join(folder, 'node_modules'), { recursive: true });
    const plan = (await surveyToolCaches()).find(({ cache }) => cache.tool === 'npx');
    assert(plan);
    ps += `4243 1 node ${join(folder, 'node_modules', '.bin', 'tool')}\n`;
    expect((await cleanToolCache(plan, true)).outcome).toBe('kept');
    expect(existsSync(folder)).toBe(true);
  });

  test('never removes the npx folder the running Stim was started from, though its title hides the path', async () => {
    const npx = join(root, '.npm', '_npx');
    const entry = join(npx, 'self', 'node_modules', 'stim', 'dist', 'cli.mjs');
    mkdirSync(dirname(entry), { recursive: true });
    writeFileSync(entry, '');
    mkdirSync(join(npx, 'b2', 'node_modules'), { recursive: true });
    const argv = process.argv;
    process.argv = [argv[0] ?? 'node', entry];
    onTestFinished(() => {
      process.argv = argv;
    });
    ps = `${process.pid} 1 stimd\n`;
    const plan = (await surveyToolCaches()).find(({ cache }) => cache.tool === 'npx');
    assert(plan);
    expect(plan).toMatchObject({ kept: null, cache: { paths: [join(npx, 'b2')] } });
    expect((await cleanToolCache(plan, true)).outcome).toBe('done');
    expect(readdirSync(npx)).toEqual(['self']);
  });

  test('keeps every npx folder while an npm exec runs that no process under it ties to a folder', async () => {
    const folder = join(root, '.npm', '_npx', 'b2');
    mkdirSync(join(folder, 'node_modules'), { recursive: true });
    ps += '4242 1 npm exec @scope/new-tool\n';
    const plan = (await surveyToolCaches()).find(({ cache }) => cache.tool === 'npx');
    expect(plan?.kept).toContain('npm exec @scope/new-tool');
    assert(plan);
    expect((await cleanToolCache({ ...plan, kept: null }, true)).outcome).toBe('kept');
    expect(existsSync(folder)).toBe(true);
  });

  test('neither runs nor promises a command for an empty cache, by its size now when acting', async () => {
    const [full] = await surveyToolCaches();
    kilobytes = 0;
    const [empty] = await surveyToolCaches();
    assert(full && empty);
    expect((await cleanToolCache(empty, false)).outcome).toBe('kept');
    expect((await cleanToolCache(full, true)).outcome).toBe('kept');
    expect(calls.filter(([file]) => file === 'npm')).toEqual([]);
    kilobytes = 8;
    expect((await cleanToolCache(empty, true)).outcome).toBe('done');
  });

  test('keeps the cache when an install started after the plan', async () => {
    ps += '4242 1 npm install\n';
    const result = await cleanToolCache({ cache: npm, bytes: 1024, kept: null }, true);
    expect(result.outcome).toBe('kept');
    expect(calls).toEqual([]);
  });
});

describe('removing a cache directory Stim deletes itself', () => {
  let root = '';
  const directory = (path: string): ToolCache => ({
    tool: 'gradle',
    label: 'Gradle caches',
    paths: [path],
    command: null,
    running: /GradleDaemon/,
  });
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'stim-tool-dirs-')));
    setExecutor({
      ...getExecutor(),
      runFileAsync: async () => '',
      runFileQuietAsync: async (file) =>
        file === 'ps' ? `${process.pid} node vitest\n` : file === 'lsof' ? `p${process.pid}\nn/\n` : null,
    });
  });
  afterEach(() => {
    resetExecutor();
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  test('renames it aside and deletes it, leaving nothing behind', async () => {
    const cache = join(root, 'modules-2');
    mkdirSync(join(cache, 'files'), { recursive: true });
    const result = await cleanToolCache({ cache: directory(cache), bytes: 1, kept: null }, true);
    expect(result.outcome).toBe('done');
    expect(readdirSync(root)).toEqual([]);
  });

  test('keeps it while a Stim build holds a build lock', async () => {
    const cache = join(root, 'modules-2');
    mkdirSync(cache);
    vi.spyOn(buildLocks, 'listBuildLocks').mockReturnValue([
      {
        path: join(root, 'ios.lock'),
        name: 'ios',
        platform: 'ios',
        key: null,
        pid: 1,
        projectRoot: null,
        startedAt: null,
        logFile: null,
        alive: true,
        unresolved: false,
      },
    ]);
    const result = await cleanToolCache({ cache: directory(cache), bytes: 1, kept: null }, true);
    expect(result).toMatchObject({ outcome: 'kept', detail: expect.stringContaining('Stim build holds') });
    expect(existsSync(cache)).toBe(true);
  });

  test('finishes a removal an earlier run renamed aside', async () => {
    const caches = join(root, 'caches');
    const leftover = join(caches, '.stim-delete-modules-2-0f0e0d0c-0b0a-4908-8706-050403020100');
    mkdirSync(join(leftover, 'files'), { recursive: true });
    vi.stubEnv('GRADLE_USER_HOME', root);
    try {
      const plan = (await surveyToolCaches()).find((entry) => entry.cache.tool === 'gradle');
      expect(plan?.cache.paths).toEqual([leftover]);
      assert(plan);
      expect((await cleanToolCache(plan, true)).outcome).toBe('done');
      expect(readdirSync(caches)).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test("removes each Gradle version's transforms and nothing else of the version", async () => {
    const caches = join(root, 'caches');
    const transforms = join(caches, '9.4.1', 'transforms');
    mkdirSync(join(transforms, '0a1b2c'), { recursive: true });
    mkdirSync(join(caches, '9.4.1', 'kotlin-dsl'));
    const leftover = join(caches, '8.13', '.stim-delete-transforms-0f0e0d0c-0b0a-4908-8706-050403020100');
    mkdirSync(join(leftover, '0a1b2c'), { recursive: true });
    mkdirSync(join(caches, '8.13', 'kotlin-dsl'));
    vi.stubEnv('GRADLE_USER_HOME', root);
    try {
      const plan = (await surveyToolCaches()).find((entry) => entry.cache.tool === 'gradle');
      expect(plan?.cache.paths.toSorted()).toEqual([leftover, transforms]);
      assert(plan);
      expect((await cleanToolCache(plan, true)).outcome).toBe('done');
      expect([readdirSync(join(caches, '8.13')), readdirSync(join(caches, '9.4.1'))]).toEqual([
        ['kotlin-dsl'],
        ['kotlin-dsl'],
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test("removes Xcode's compilation cache only while no Xcode build runs, Xcode app open or not", async () => {
    const cache = join(root, 'Library', 'Developer', 'Xcode', 'DerivedData', 'CompilationCache.noindex');
    mkdirSync(join(cache, 'aa'), { recursive: true });
    vi.stubEnv('HOME', root);
    try {
      const plan = (await surveyToolCaches()).find((entry) => entry.cache.paths.includes(cache));
      assert(plan);
      const open = [
        '/Applications/Xcode.app/Contents/MacOS/Xcode',
        '/Applications/Xcode.app/Contents/SharedFrameworks/XCBuild.framework/Versions/A/PlugIns/XCBBuildService.bundle/Contents/MacOS/XCBBuildService',
        '/Applications/Xcode.app/Contents/SharedFrameworks/SourceKit.framework/Versions/A/XPCServices/SourceKitService.xpc/Contents/MacOS/SourceKitService',
      ];
      expect(planToolCaches([plan.cache], open, new Map())[0]?.kept).toBeNull();
      const running = [...open, `/Applications/Xcode.app/Contents/Developer/usr/bin/xcodebuild -scheme App`];
      expect(planToolCaches([plan.cache], running, new Map())[0]?.kept).toContain('xcodebuild');
      expect((await cleanToolCache(plan, true)).outcome).toBe('done');
      expect(existsSync(cache)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test("removes Cargo's extracted sources and git checkouts, never the downloads they come from", async () => {
    for (const dir of [
      'registry/src/index-a/serde-1.0.0',
      'registry/cache/index-a',
      'git/checkouts/dep-a',
      'git/db/dep-a',
    ])
      mkdirSync(join(root, dir), { recursive: true });
    vi.stubEnv('CARGO_HOME', root);
    try {
      const plan = (await surveyToolCaches()).find((entry) => entry.cache.tool === 'cargo');
      expect(plan?.cache.paths).toEqual([join(root, 'registry', 'src'), join(root, 'git', 'checkouts')]);
      assert(plan);
      expect(planToolCaches([plan.cache], ['/Users/me/.cargo/bin/cargo build'], new Map())[0]?.kept).toContain('cargo');
      expect((await cleanToolCache(plan, true)).outcome).toBe('done');
      expect([readdirSync(join(root, 'registry')), readdirSync(join(root, 'git'))]).toEqual([['cache'], ['db']]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test.skipIf(process.platform !== 'darwin')(
    "removes React Native's downloads and only reports the SwiftPM xcframeworks builds link into",
    async () => {
      const cache = join(root, 'Library', 'Caches', 'ReactNative');
      const artifacts = join(cache, 'spm-artifacts');
      mkdirSync(join(artifacts, '0.88.2', 'debug', 'React.xcframework'), { recursive: true });
      writeFileSync(join(cache, 'hermes-ios-0.14.1-debug.tar.gz'), 'x');
      vi.stubEnv('HOME', root);
      try {
        const plan = (await surveyToolCaches()).find((entry) =>
          entry.cache.paths.some((path) => path.startsWith(cache)),
        );
        expect(plan?.cache.paths).toEqual([join(cache, 'hermes-ios-0.14.1-debug.tar.gz')]);
        assert(plan);
        expect(
          planToolCaches([plan.cache], ['/usr/bin/ruby /usr/local/bin/pod install'], new Map())[0]?.kept,
        ).toContain('pod install');
        expect((await cleanToolCache(plan, true)).outcome).toBe('done');
        expect(readdirSync(cache)).toEqual(['spm-artifacts']);
        expect(reportedCaches(process.env, []).map(({ path }) => path)).toContain(artifacts);
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  test('keeps a cache directory that is a link, and what it points to', async () => {
    const target = join(root, 'external-modules');
    mkdirSync(target);
    const link = join(root, 'modules-2');
    symlinkSync(target, link, 'dir');
    const result = await cleanToolCache({ cache: directory(link), bytes: 1, kept: null }, true);
    expect(result).toMatchObject({ outcome: 'kept', detail: expect.stringContaining('is a link') });
    expect(existsSync(target)).toBe(true);
  });

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'reports a removal that fails after the rename as failed with the bytes left aside',
    async () => {
      const cache = join(root, 'modules-2');
      const locked = join(cache, 'locked');
      mkdirSync(locked, { recursive: true });
      writeFileSync(join(locked, 'blob'), 'x'.repeat(4096));
      chmodSync(locked, 0o500);
      try {
        const result = await cleanToolCache({ cache: directory(cache), bytes: 8192, kept: null }, true);
        expect(result.outcome).toBe('failed');
        expect(result.detail).toContain('left aside');
        expect(readdirSync(root).filter((name) => name.startsWith('.stim-delete-modules-2-'))).toHaveLength(1);
      } finally {
        for (const name of readdirSync(root)) chmodSync(join(root, name, 'locked'), 0o700);
      }
    },
  );

  test('never deletes a path outside the test runner temporary directory', async () => {
    const result = await cleanToolCache(
      { cache: directory('/nonexistent/stim-test/modules-2'), bytes: 1, kept: null },
      true,
    );
    expect(result).toMatchObject({
      outcome: 'kept',
      detail: expect.stringContaining('outside its temporary directory'),
    });
  });
});

describe('Bun, Yarn 2+ and pnpm stores', () => {
  let root = '';
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'stim-js-caches-')));
    vi.stubEnv('BUN_INSTALL_CACHE_DIR', join(root, 'bun-cache'));
    vi.stubEnv('YARN_GLOBAL_FOLDER', join(root, 'berry'));
    vi.stubEnv('YARN_CACHE_FOLDER', join(root, 'yarn-classic'));
    vi.stubEnv('PNPM_HOME', join(root, 'pnpm'));
    setExecutor({
      ...getExecutor(),
      findExecutable: (name) => join('/usr/local/bin', name),
      runFileAsync: async () => '',
      runFileQuietAsync: async (file) =>
        file === 'ps' ? `${process.pid} node vitest\n` : file === 'lsof' ? `p${process.pid}\nn/\n` : null,
    });
  });
  afterEach(() => {
    resetExecutor();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  test.each([
    { name: 'runs bun pm cache rm when its global store is empty', links: false },
    { name: 'only reports the Bun cache while its global store holds a link', links: true },
  ])('$name', async ({ links }) => {
    const cache = join(root, 'bun-cache');
    mkdirSync(join(cache, 'pkg@1.0.0@@@1'), { recursive: true });
    if (links) mkdirSync(join(cache, 'links', 'pkg@1.0.0-0a57719f75d98280'), { recursive: true });
    const plan = (await surveyToolCaches()).find(({ cache: each }) => each.tool === 'bun');
    expect(plan?.cache.command ?? null).toEqual(links ? null : ['bun', 'pm', 'cache', 'rm']);
    expect(reportedCaches(process.env, []).some(({ path }) => path === cache)).toBe(links);
  });

  test('keeps the Bun cache when its global store gains a link after the plan', async () => {
    const cache = join(root, 'bun-cache');
    mkdirSync(join(cache, 'pkg@1.0.0@@@1'), { recursive: true });
    const plan = (await surveyToolCaches()).find(({ cache: each }) => each.tool === 'bun');
    assert(plan);
    mkdirSync(join(cache, 'links', 'pkg@1.0.0-0a57719f75d98280'), { recursive: true });
    expect((await cleanToolCache(plan, true)).outcome).toBe('kept');
  });

  test("removes Yarn 2+'s global cache before yarn cache clean, keeping the rest of the global folder", async () => {
    mkdirSync(join(root, 'berry', 'cache'), { recursive: true });
    mkdirSync(join(root, 'berry', 'metadata'));
    mkdirSync(join(root, 'yarn-classic'));
    const yarn = (await surveyToolCaches()).filter(({ cache }) => cache.tool === 'yarn');
    expect(yarn.map(({ cache }) => cache.paths)).toEqual([
      [join(root, 'berry', 'cache')],
      [join(root, 'yarn-classic')],
    ]);
    assert(yarn[0]);
    expect((await cleanToolCache(yarn[0], true)).outcome).toBe('done');
    expect(readdirSync(join(root, 'berry'))).toEqual(['metadata']);
  });

  test('reports a .pnpm-store beside known projects once', () => {
    const stray = join(root, 'dev', '.pnpm-store');
    mkdirSync(stray, { recursive: true });
    const projects = [join(root, 'dev', 'app-a'), join(root, 'dev', 'app-b'), join(root, 'other', 'app-c')];
    expect(reportedCaches(process.env, projects).filter(({ path }) => path.startsWith(root))).toEqual([
      expect.objectContaining({ path: stray, command: expect.stringContaining('rm -rf') }),
    ]);
  });
});

test("the survey never lists Exact's shared cache, with every tool present", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'stim-tool-survey-')));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const exact = join(home, '.cache', 'exact');
  mkdirSync(exact, { recursive: true });
  writeFileSync(join(exact, 'toolchain'), 'x');
  mkdirSync(join(home, '.npm', '_cacache'), { recursive: true });
  for (const [name, value] of Object.entries({
    HOME: home,
    USERPROFILE: home,
    XDG_CACHE_HOME: join(home, '.cache'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    GRADLE_USER_HOME: join(home, '.gradle'),
    npm_config_cache: join(home, '.npm'),
    NPM_CONFIG_CACHE: join(home, '.npm'),
    YARN_CACHE_FOLDER: join(home, '.cache', 'yarn'),
    PNPM_HOME: join(home, '.local', 'share', 'pnpm'),
  }))
    vi.stubEnv(name, value);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  setExecutor({
    ...getExecutor(),
    findExecutable: (name) => join('/usr/local/bin', name),
    runFileAsync: async () => '',
    runFileQuietAsync: async (file) => (file === 'ps' ? `${process.pid} node vitest\n` : null),
  });
  onTestFinished(resetExecutor);

  const plans = await surveyToolCaches();

  expect(plans.map(({ cache }) => cache.tool)).toContain('npm');
  expect(
    plans
      .flatMap(({ cache }) => cache.paths)
      .filter((path) => path === exact || path.startsWith(`${exact}${sep}`) || exact.startsWith(`${path}${sep}`)),
  ).toEqual([]);
});

test.each([
  { tool: 'cargo', line: '/Users/me/.cargo/bin/cargo build --release', kept: true },
  { tool: 'cargo', line: '/Users/me/.cargo/bin/rust-analyzer', kept: false },
  { tool: 'sccache', line: '/opt/homebrew/bin/sccache', kept: true },
  { tool: 'ccache', line: '/opt/homebrew/bin/ccache /usr/bin/clang -c a.c', kept: true },
  {
    tool: 'brew',
    line: '/opt/homebrew/Library/Homebrew/vendor/portable-ruby/current/bin/ruby -W1 /opt/homebrew/Library/Homebrew/brew.rb install jq',
    kept: true,
  },
  { tool: 'brew', line: '/opt/homebrew/bin/adb track-devices', kept: false },
])('a $tool cache is kept while this runs ($kept): $line', async ({ tool, line, kept }) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'stim-tool-running-')));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  for (const dir of ['cargo/registry/src', 'ccache', 'sccache', 'Homebrew'])
    mkdirSync(join(home, dir), { recursive: true });
  for (const [name, value] of Object.entries({
    CARGO_HOME: join(home, 'cargo'),
    CCACHE_DIR: join(home, 'ccache'),
    SCCACHE_DIR: join(home, 'sccache'),
    HOMEBREW_CACHE: join(home, 'Homebrew'),
  }))
    vi.stubEnv(name, value);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  setExecutor({
    ...getExecutor(),
    findExecutable: (name) => join('/usr/local/bin', name),
    runFileQuietAsync: async (file) => (file === 'ps' ? `${process.pid} node vitest\n` : null),
  });
  onTestFinished(resetExecutor);

  const cache = (await surveyToolCaches()).find((plan) => plan.cache.tool === tool)?.cache;
  assert(cache);
  expect(planToolCaches([cache], [line], new Map())[0]?.kept !== null).toBe(kept);
});

test('clears ccache through its own command, on exactly the directory Stim measured', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'stim-ccache-')));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  vi.stubEnv('CCACHE_DIR', dir);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const calls: string[][] = [];
  setExecutor({
    ...getExecutor(),
    findExecutable: (name) => (name === 'ccache' ? '/usr/local/bin/ccache' : null),
    runFileAsync: async (file, args) => {
      calls.push([file, ...args]);
      return file === 'du' ? `8\t${dir}\n` : '';
    },
    runFileQuietAsync: async (file) =>
      file === 'ps' ? `${process.pid} node vitest\n` : file === 'lsof' ? `p${process.pid}\nn/\n` : null,
  });
  onTestFinished(resetExecutor);

  const plan = (await surveyToolCaches()).find((entry) => entry.cache.tool === 'ccache');
  assert(plan);
  expect((await cleanToolCache(plan, true)).outcome).toBe('done');
  expect(calls.filter(([file]) => file === 'ccache')).toEqual([['ccache', '--dir', dir, '--clear']]);
});
