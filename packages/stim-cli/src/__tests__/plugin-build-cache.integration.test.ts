import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import { processContext } from '../cli-operation.ts';
import { buildIosOperation } from '../commands/ios/build.ts';
import { DEFAULT_DEPS } from '../commands/ios/dependencies.ts';
import { writeWorkspaceState } from '../workspace/workspace-state.ts';
import { installPlugin } from './_plugin-fixture.ts';

let dir: string;
let home: string;

const kit = vi.hoisted((): { timeoutMs: number | undefined } => ({ timeoutMs: undefined }));
vi.mock('../kit-host.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../kit-host.ts')>();
  return {
    ...actual,
    startKitWorker: (options: Parameters<typeof actual.startKitWorker>[0]) =>
      actual.startKitWorker({
        ...options,
        project: options.project && {
          ...options.project,
          memberTimeoutMs: kit.timeoutMs ?? options.project.memberTimeoutMs,
        },
      }),
  };
});

const toolchain = vi.hoisted(() => ({ xcode: 'Xcode 27.1' }));
vi.mock('../integrations/native-xcode-ios.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../integrations/native-xcode-ios.ts')>()),
  xcodeToolchain: async () => ({ ...toolchain }),
}));

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'stim-plugin-cache-')));
  home = join(dir, 'home');
  mkdirSync(home);
  vi.stubEnv('STIM_HOME', home);
  vi.stubEnv('STIM_BUILD_CACHE', join(dir, 'cache'));
  const host = vi.spyOn(DEFAULT_DEPS, 'hostPlatform').mockReturnValue('darwin');
  onTestFinished(() => host.mockRestore());
});

afterEach(() => {
  kit.timeoutMs = undefined;
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const builds = () => (existsSync(join(dir, 'builds')) ? readFileSync(join(dir, 'builds'), 'utf8').length : 0);

/**
 * A plugin whose iOS build writes `out/Fixture.app` and counts itself, and whose `cache` member is `cache`. The build
 * runs `during`, a shell line, in the project root. Installed with `stim plugin add` unless `directory`.
 */
function plugin(cache: string, { during = '', directory = false } = {}): string {
  const source = join(dir, 'plugin');
  rmSync(source, { recursive: true, force: true });
  mkdirSync(source);
  writeFileSync(
    join(source, 'package.json'),
    JSON.stringify({
      name: 'fixture',
      version: '1.0.0',
      stimPlugin: {
        kinds: { project: 3 },
        project: {
          id: 'fixture',
          name: 'Fixture',
          markers: ['fixture.marker'],
          module: 'plugin.mjs',
          targets: { ios: {} },
        },
      },
    }),
  );
  const script = [
    `printf x >> ${JSON.stringify(join(dir, 'builds'))}`,
    'mkdir -p out/Fixture.app',
    `printf '%s' '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>dev.stim.fixture</string></dict></plist>' > out/Fixture.app/Info.plist`,
    during,
  ].join('\n');
  writeFileSync(
    join(source, 'plugin.mjs'),
    `export const createProjectPlugin = (host) => ({ ios: {
      build: () => ({ argv: ['/bin/sh', '-c', ${JSON.stringify(script)}], env: {} }),
      result: () => ({ app: host.root + '/out/Fixture.app', diagnostics: [] }),
      cache: ${cache},
    } });`,
  );
  const entry = directory ? source : installPlugin(home, source);
  writeFileSync(join(home, 'config.json'), JSON.stringify({ plugins: [entry] }));
  return entry;
}

function project(name = 'project'): string {
  const root = join(dir, name);
  mkdirSync(join(root, 'native'), { recursive: true });
  writeFileSync(join(root, 'fixture.marker'), '');
  writeFileSync(join(root, 'native', 'App.swift'), 'let a = 1\n');
  return root;
}

let lastKey: string | null = null;

async function build(root: string): Promise<string> {
  const output = vi.fn<ReturnType<typeof processContext>['output']>();
  ({ cacheKey: lastKey } = await buildIosOperation({ ...processContext(root), output }, root, {
    remoteBuild: 'local',
  }));
  return output.mock.calls.map(([, text]) => text).join('');
}

const NATIVE = `() => ({ inputs: [{ name: 'native', path: 'native' }], relocatable: true })`;

test.skipIf(process.platform === 'win32')(
  'an unchanged rebuild comes from the cache with no build, and an input edit misses naming that input',
  async () => {
    plugin(NATIVE);
    const root = project();
    expect(await build(root)).toContain('miss');
    expect(builds()).toBe(1);
    expect(await build(root)).toMatch(/fingerprint\s+\S+ hit/);
    expect(builds()).toBe(1);
    // A build-only run records no last build, which stim ios records and the miss line compares with.
    writeWorkspaceState(root, {
      lastIosBuild: { platform: 'ios', fingerprint: lastKey?.split('-')[0], cacheKey: lastKey, startedAt: '' },
    });
    writeFileSync(join(root, 'native', 'App.swift'), 'let a = 2\n');
    expect(await build(root)).toContain('native/App.swift');
    expect(builds()).toBe(2);
  },
  30_000,
);

test.skipIf(process.platform === 'win32').each([
  ['throws', `() => { throw new Error('no plan today'); }`, 'no plan today'],
  ['blocks its worker', `() => { for (;;); }`, 'did not finish within 750ms'],
  ['returns another shape', `() => ({ inputs: [] })`, 'inputs is not a list of 1 to 256 inputs'],
  ['declines', `() => ({ ineligible: 'release builds embed code' })`, 'release builds embed code'],
  ['names a path as an input', `() => ({ inputs: [{ name: '/abs', path: 'native' }] })`, 'not plain segments'],
  [
    'gives a parameter JSON would change',
    `() => ({ inputs: [{ name: 'native', path: 'native' }], parameters: { abis: new Map([['arm64', 1]]) } })`,
    'parameters holds a value JSON does not keep',
  ],
  ['is not a function', 'null', 'ios.cache is not a function'],
  ['names a missing input', `() => ({ inputs: [{ name: 'gone', path: 'gone' }] })`, 'gone, which is missing'],
])('a cache member that %s builds uncached and the miss line says why', async (_, cache, reason) => {
  plugin(cache);
  const root = project();
  kit.timeoutMs = 750;
  const out = await build(root);
  expect(builds()).toBe(1);
  expect(out).toContain(reason);
  await build(root);
  expect(builds()).toBe(2);
});

test.skipIf(process.platform === 'win32')('a plugin loaded from a directory builds uncached', async () => {
  plugin(NATIVE, { directory: true });
  const root = project();
  expect(await build(root)).toContain('loaded from a directory');
  await build(root);
  expect(builds()).toBe(2);
});

test.skipIf(process.platform === 'win32')(
  'an input that changes while the app builds leaves nothing stored under the key read before it, and says which',
  async () => {
    plugin(NATIVE, { during: 'echo late > native/Late.swift' });
    const root = project();
    expect(await build(root)).toContain('not stored: native/Late.swift changed during the build');
    rmSync(join(root, 'native', 'Late.swift'));
    await build(root);
    expect(builds()).toBe(2);
  },
);

test.skipIf(process.platform === 'win32').each([
  [true, 1],
  [false, 2],
])('with relocatable %s, a second checkout with the same inputs takes %i builds in all', async (relocatable, total) => {
  plugin(`() => ({ inputs: [{ name: 'native', path: 'native' }], relocatable: ${relocatable} })`);
  await build(project('one'));
  await build(project('two'));
  expect(builds()).toBe(total);
});

test.skipIf(process.platform === 'win32')(
  'an environment value under the root keys the same in every checkout, and apart from relative or longer paths',
  async () => {
    plugin(`() => ({ inputs: [{ name: 'native', path: 'native' }], environment: ['FIXTURE_DIR'], relocatable: true })`);
    for (const [name, value] of [
      ['one', (root: string) => join(root, 'native')],
      ['two', (root: string) => join(root, 'native')],
      ['three', () => 'native'],
      ['four', (root: string) => `/scratch${root}/native`],
      ['five', (root: string) => `/scratch${root}/native`],
    ] as const) {
      const root = project(name);
      vi.stubEnv('FIXTURE_DIR', value(root));
      await build(root);
    }
    expect(builds()).toBe(4);
  },
);

test.skipIf(process.platform === 'win32')(
  'a git-visible input ignores the files git ignores, and git listing nothing there builds uncached',
  async () => {
    plugin(`() => ({ inputs: [{ name: 'native', path: 'native', gitVisible: true }], relocatable: true })`);
    const root = project();
    writeFileSync(join(root, '.gitignore'), 'native/build/\nout/\n');
    execFileSync('git', ['init', '-q'], { cwd: root });
    await build(root);
    mkdirSync(join(root, 'native', 'build'));
    writeFileSync(join(root, 'native', 'build', 'Derived.o'), 'object');
    await build(root);
    expect(builds()).toBe(1);
    writeFileSync(join(root, '.gitignore'), 'native/\nout/\n');
    expect(await build(root)).toContain('git lists none');
    expect(builds()).toBe(2);
    plugin(`() => ({ inputs: [{ name: 'link', path: 'link', gitVisible: true }], relocatable: true })`);
    symlinkSync('missing', join(root, 'link'));
    expect(await build(root)).toContain('link, which Stim cannot resolve');
    expect(builds()).toBe(3);
    plugin(`() => ({ inputs: [{ name: 'all', path: '.', gitVisible: true }], relocatable: true })`);
    writeFileSync(join(root, '.gitignore'), '*\n');
    expect(await build(root)).toContain('all, and git lists none');
    expect(builds()).toBe(4);
  },
);

test.skipIf(process.platform === 'win32')(
  'a link in a git-visible input hashes the files git lists at its target, and a target git lists nothing in whole',
  async () => {
    plugin(`() => ({ inputs: [{ name: 'native', path: 'native', gitVisible: true }], relocatable: true })`);
    const root = project();
    mkdirSync(join(root, 'shared'));
    writeFileSync(join(root, 'shared', 'Code.swift'), 'let b = 1\n');
    symlinkSync('../shared', join(root, 'native', 'Shared'));
    writeFileSync(join(root, '.gitignore'), 'shared/build/\nout/\n');
    execFileSync('git', ['init', '-q'], { cwd: root });
    await build(root);
    mkdirSync(join(root, 'shared', 'build'));
    writeFileSync(join(root, 'shared', 'build', 'Derived.o'), 'object');
    await build(root);
    expect(builds()).toBe(1);
    writeFileSync(join(root, 'shared', 'Code.swift'), 'let b = 2\n');
    await build(root);
    expect(builds()).toBe(2);
    mkdirSync(join(root, 'gen'));
    writeFileSync(join(root, 'gen', 'Gen.swift'), 'let g = 1\n');
    writeFileSync(join(root, '.gitignore'), 'shared/build/\ngen/\nout/\n');
    symlinkSync('../gen', join(root, 'native', 'Gen'));
    await build(root);
    await build(root);
    expect(builds()).toBe(3);
    writeFileSync(join(root, 'gen', 'Gen.swift'), 'let g = 2\n');
    await build(root);
    expect(builds()).toBe(4);
    plugin(`() => ({ inputs: [{ name: 'native', path: 'linked', gitVisible: true }], relocatable: true })`);
    symlinkSync('native', join(root, 'linked'));
    writeFileSync(join(root, '.gitignore'), 'shared/build/\ngen/\nnative/build/\nout/\n');
    await build(root);
    mkdirSync(join(root, 'native', 'build'));
    writeFileSync(join(root, 'native', 'build', 'Derived.o'), 'object');
    await build(root);
    expect(builds()).toBe(5);
    writeFileSync(join(root, 'native', 'App.swift'), 'let a = 2\n');
    await build(root);
    expect(builds()).toBe(6);
  },
);
