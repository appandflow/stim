import { execSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import {
  cargoTargetDirsAsync,
  discoveredBuildDirs,
  existingBuildDirKindsAsync,
  isBuildDirPath,
  isDerivedDataLayout,
  regenerableDirProblem,
  xcodebuildOutputDirs,
} from '../workspace/regenerable-dirs.ts';
import { writeDerivedData } from './_factories.ts';
import { FIXTURE_MARKER } from './_plugin-fixture.ts';

vi.mock('../integrations/known-plugins.ts', async (actual) =>
  (await import('./_plugin-fixture.ts')).knownWithFixture(await actual()),
);

let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'stim-regenerable-dirs-')));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function dir(...parts: string[]): string {
  const path = join(root, ...parts);
  mkdirSync(path, { recursive: true });
  return path;
}

test('a directory is DerivedData by its Build and ModuleCache or Logs layout, whatever its name', () => {
  writeDerivedData(dir('anything'));
  expect(isDerivedDataLayout(join(root, 'anything'))).toBe(true);

  dir('build-only', 'Build', 'Products');
  expect(isDerivedDataLayout(join(root, 'build-only'))).toBe(false);

  dir('logs-only', 'Logs');
  expect(isDerivedDataLayout(join(root, 'logs-only'))).toBe(false);

  dir('plain-build', 'Build');
  dir('plain-build', 'Logs');
  expect(isDerivedDataLayout(join(root, 'plain-build'))).toBe(false);

  dir('module-cache', 'Build', 'Intermediates.noindex');
  dir('module-cache', 'ModuleCache.noindex');
  expect(isDerivedDataLayout(join(root, 'module-cache'))).toBe(true);
});

test('a .dd directory laid out as DerivedData and android CMake directories are build output to delete; the rest is not', () => {
  writeDerivedData(dir('.dd'));
  dir('android', '.cxx');
  dir('android', 'app', '.cxx');
  dir('android', 'mylib', '.cxx');
  dir('android', 'build', '.cxx');
  dir('ios', '.cxx');
  dir('.cxx');
  dir('node_modules', 'react-native', 'android', '.cxx');
  dir('other', '.dd', 'Build');

  expect(discoveredBuildDirs(root).toSorted()).toEqual(
    [
      join(root, '.dd'),
      join(root, 'android', '.cxx'),
      join(root, 'android', 'app', '.cxx'),
      join(root, 'android', 'mylib', '.cxx'),
    ].toSorted(),
  );
});

test("a Gradle module's build and .cxx directly under the root or android/ are build output; a build without a Gradle file beside it is not", () => {
  for (const module of ['ReactAndroid', join('android', 'mylib'), join('android', 'app')]) {
    writeFileSync(join(dir(module, 'build'), '..', 'build.gradle.kts'), '');
    dir(module, '.cxx');
  }
  dir('docs', 'build');
  dir('nested', 'lib', 'build');
  writeFileSync(join(root, 'nested', 'lib', 'build.gradle'), '');

  expect(discoveredBuildDirs(root).toSorted()).toEqual(
    [
      join(root, 'ReactAndroid', 'build'),
      join(root, 'ReactAndroid', '.cxx'),
      join(root, 'android', 'mylib', 'build'),
      join(root, 'android', 'mylib', '.cxx'),
      join(root, 'android', 'app', '.cxx'),
    ].toSorted(),
  );
  expect(isBuildDirPath(join(root, 'ReactAndroid', 'build'))).toBe(true);
  expect(isBuildDirPath(join(root, 'ReactAndroid', '.cxx'))).toBe(true);
  expect(isBuildDirPath(join(root, 'android', 'mylib', 'build'))).toBe(true);
  expect(isBuildDirPath(join(root, 'docs', 'build'))).toBe(false);
});

test.each([
  ['in ios/ beside an Xcode workspace', 'ios', 'App.xcworkspace'],
  ['at the root beside an Xcode project', '.', 'App.xcodeproj'],
])(
  'in the build folder %s, xcodebuild entries and DerivedData go and what pod install writes stays',
  (_, at, container) => {
    dir(at, container);
    writeDerivedData(dir(at, 'build'));
    dir(at, 'build', 'Index.noindex');
    dir(at, 'build', 'generated', 'ios');
    dir(at, 'build', 'rncore-facades');
    writeDerivedData(dir(at, 'build', 'derived'));
    const build = join(root, at, 'build');

    expect(discoveredBuildDirs(root).toSorted()).toEqual(
      ['Build', 'ModuleCache.noindex', 'Index.noindex', 'derived'].map((name) => join(build, name)).toSorted(),
    );
    for (const name of ['Build', 'Index.noindex', 'derived']) expect(isBuildDirPath(join(build, name))).toBe(true);
    for (const name of ['generated', 'rncore-facades', 'Logs']) expect(isBuildDirPath(join(build, name))).toBe(false);
    expect(xcodebuildOutputDirs(root)).toEqual([]);

    rmSync(join(root, at, container), { recursive: true });
    expect(discoveredBuildDirs(root)).toEqual([]);
    expect(isBuildDirPath(join(build, 'Build'))).toBe(false);
  },
);

test('a .next beside a Next.js config or next dependency is build output, at the root or one directory down; another .next is not', () => {
  writeFileSync(join(root, 'next.config.mjs'), '');
  dir('.next', 'cache');
  writeFileSync(join(dir('web', '.next'), '..', 'next.config.ts'), '');
  writeFileSync(join(dir('site', '.next'), '..', 'package.json'), JSON.stringify({ dependencies: { next: '16.0.0' } }));
  writeFileSync(join(dir('other', '.next'), '..', 'package.json'), JSON.stringify({ dependencies: { vite: '7.0.0' } }));
  writeFileSync(join(dir('apps', 'deep', '.next'), '..', 'next.config.js'), '');

  expect(discoveredBuildDirs(root).toSorted()).toEqual(
    [join(root, '.next'), join(root, 'web', '.next'), join(root, 'site', '.next')].toSorted(),
  );
  expect(isBuildDirPath(join(root, 'web', '.next'))).toBe(true);
  expect(isBuildDirPath(join(root, 'site', '.next'))).toBe(true);
  expect(isBuildDirPath(join(root, 'other', '.next'))).toBe(false);
});

test('the Cargo target/ of an Exact app is build output; a target/ in any other project, or a link, is not', () => {
  for (const name of ['exact.mjs', 'Cargo.toml']) writeFileSync(join(root, name), '');
  dir('target', 'debug');
  dir('apple', 'target');
  expect(discoveredBuildDirs(root)).toEqual([join(root, 'target')]);
  expect(isBuildDirPath(join(root, 'target'))).toBe(true);
  expect(isBuildDirPath(join(root, 'apple', 'target'))).toBe(false);

  rmSync(join(root, 'exact.mjs'));
  expect(discoveredBuildDirs(root)).toEqual([]);
  expect(isBuildDirPath(join(root, 'target'))).toBe(false);

  writeFileSync(join(root, 'exact.mjs'), '');
  rmSync(join(root, 'target'), { recursive: true });
  symlinkSync(dir('elsewhere', 'target'), join(root, 'target'));
  expect(discoveredBuildDirs(root)).toEqual([]);
});

test('the output a known plugin that is not installed declares is build output beside its marker, and nowhere else', () => {
  dir('target', 'debug');
  dir('apple', 'target');
  expect(discoveredBuildDirs(root)).toEqual([]);

  writeFileSync(join(root, FIXTURE_MARKER), '');
  writeFileSync(join(root, 'apple', 'package.json'), '{}');
  expect(discoveredBuildDirs(root)).toEqual([join(root, 'target')]);
  expect(isBuildDirPath(join(root, 'target'))).toBe(true);
  expect(isBuildDirPath(join(root, 'apple', 'target'))).toBe(false);
});

test.each([
  ['declares none of its package dependencies', JSON.stringify({ dependencies: { express: '5.0.0' } }), true],
  ['declares one of its package dependencies', JSON.stringify({ dependencies: { 'nitro-ui-core': '1.0.0' } }), false],
  ['does not parse', '{', false],
])(
  'a folder holding the NitroUI plugin markers whose package.json %s keeps the fixed build output ($2)',
  async (_, manifest, fixed) => {
    writeFileSync(join(root, 'app.json'), '{}');
    writeFileSync(join(root, 'package.json'), manifest);
    dir('android', 'app', 'build');
    expect((await existingBuildDirKindsAsync(root)).dirs).toEqual(fixed ? [join(root, 'android', 'app', 'build')] : []);
  },
);

test.each([
  ['.rustc_info.json at its root', ['.rustc_info.json'], true],
  ['a profile holding .fingerprint', ['debug/.fingerprint/'], true],
  ['a profile Cargo 1.100 wrote', ['debug/.cargo-lock', 'debug/build/'], true],
  ['only a build folder in a child', ['web/build/'], false],
  ['only a signed CACHEDIR.TAG in a child, beside other output', ['cache/CACHEDIR.TAG', 'releases/file'], false],
  ['no Cargo files', ['web/index.js'], false],
  ['only a regular file named .fingerprint', ['exports/.fingerprint'], false],
])(
  'a target/ beside Cargo.toml with %s is a Cargo target ($2) and never listed as build output',
  async (_, entries, recognised) => {
    writeFileSync(join(root, 'Cargo.toml'), '');
    for (const entry of entries) {
      if (entry.endsWith('/')) dir('target', entry);
      else {
        dir('target', entry.split('/').slice(0, -1).join('/'));
        writeFileSync(
          join(root, 'target', entry),
          entry.endsWith('CACHEDIR.TAG') ? 'Signature: 8a477f597d28d172789f06886806bc55\n' : '',
        );
      }
    }
    expect(await cargoTargetDirsAsync(root)).toEqual(recognised ? [join(root, 'target')] : []);
    expect((await existingBuildDirKindsAsync(root)).dirs).toEqual([]);
    expect(isBuildDirPath(join(root, 'target'))).toBe(false);
    rmSync(join(root, 'Cargo.toml'));
    expect(await cargoTargetDirsAsync(root)).toEqual([]);
  },
);

test('a Cargo target/ that both the Exact rule and the CACHEDIR.TAG rule recognise is listed once', async () => {
  writeFileSync(join(root, 'exact.mjs'), '');
  dir('target');
  expect(await cargoTargetDirsAsync(root)).toEqual([join(root, 'target')]);
  writeFileSync(join(root, 'target', 'CACHEDIR.TAG'), 'Signature: 8a477f597d28d172789f06886806bc55\n');
  expect(await cargoTargetDirsAsync(root)).toEqual([join(root, 'target')]);
  expect(discoveredBuildDirs(root)).toEqual([join(root, 'target')]);
});

test('a .dd without the DerivedData layout, or a link to one, is not build output', () => {
  dir('.dd', 'notes');
  expect(discoveredBuildDirs(root)).toEqual([]);

  rmSync(join(root, '.dd'), { recursive: true });
  writeDerivedData(dir('elsewhere', 'real'));
  symlinkSync(join(root, 'elsewhere', 'real'), join(root, '.dd'));
  expect(discoveredBuildDirs(root)).toEqual([]);
  expect(xcodebuildOutputDirs(root)).toEqual([]);
});

test('xcodebuild output under another name is reported and never listed as deletable', async () => {
  writeDerivedData(dir('build'));
  writeDerivedData(dir('build-device'));
  writeDerivedData(dir('.dd'));
  writeDerivedData(dir('node_modules', 'cache'));
  dir('src', 'Build', 'Products');

  expect(xcodebuildOutputDirs(root).toSorted()).toEqual([join(root, 'build'), join(root, 'build-device')]);
  expect((await existingBuildDirKindsAsync(root)).dirs).toEqual([join(root, '.dd')]);
});

test('isBuildDirPath re-recognizes build output at the moment of deletion', () => {
  const dd = dir('.dd');
  writeDerivedData(dd);
  expect(isBuildDirPath(dd)).toBe(true);
  expect(isBuildDirPath(join(root, 'android', 'app', '.cxx'))).toBe(true);
  expect(isBuildDirPath(join(root, 'android', 'app', 'build'))).toBe(true);
  expect(isBuildDirPath(join(root, 'src', '.cxx'))).toBe(false);
  expect(isBuildDirPath(join(root, 'build-device'))).toBe(false);

  rmSync(join(dd, 'Build'), { recursive: true });
  expect(isBuildDirPath(dd)).toBe(false);
});

test.skipIf(process.platform === 'win32')(
  'with recentMs, a SwiftPM .build whose top-level entry a build wrote within that time stays, and one written before it goes',
  async () => {
    execSync('git init -q', { cwd: root });
    writeFileSync(join(root, '.gitignore'), '/.build/\n');
    writeFileSync(join(root, 'Package.swift'), '// swift-tools-version: 6.0\n');
    const build = dir('.build');
    const debug = dir('.build', 'debug');
    const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000);
    utimesSync(build, minutesAgo(20), minutesAgo(20));
    utimesSync(debug, minutesAgo(1), minutesAgo(1));

    expect(await regenerableDirProblem(root, build, undefined, { recentMs: 10 * 60_000 })).toBe(
      `a build may still use it: ${debug} was written in that time (the last 10 minutes)`,
    );

    utimesSync(debug, minutesAgo(20), minutesAgo(20));
    expect(await regenerableDirProblem(root, build, undefined, { recentMs: 10 * 60_000 })).toBeNull();
  },
);

const NOT_DECLARABLE = 'worktree.outputs takes only folders inside the repository, outside node_modules and Pods';

test.skipIf(process.platform === 'win32')(
  'a declared .next elsewhere in the checkout is kept while just written',
  async () => {
    execSync('git init -q', { cwd: root });
    writeFileSync(join(root, '.gitignore'), '.next/\n');
    writeFileSync(
      join(root, '.stim.json'),
      JSON.stringify({ worktree: { outputs: ['sites/web/.next', './sites/web/.next/'] } }),
    );
    const next = dir('sites', 'web', '.next');

    const { declared } = await existingBuildDirKindsAsync(root);

    expect(declared).toEqual({ checkout: root, dirs: [next] });
    expect(await regenerableDirProblem(root, next, undefined, { ...declared, recentMs: 60_000 })).toBe(
      `a build may still use it: ${next} was written in that time (the last 1 minutes)`,
    );
  },
);

test.each([
  ['every file is ignored there', 'build/\n', [], null],
  ['one is tracked there', 'build/\n', ['build/kept'], 'it holds files git tracks'],
  ['one is not ignored there', '*.apk\n', [], 'it holds files git does not ignore'],
])(
  'the build output of a Gradle module in a nested repository is judged by its own git: %s',
  async (_, ignore, tracked, reason) => {
    execSync('git init -q', { cwd: root });
    writeFileSync(join(root, '.gitignore'), 'build/\n');
    const nested = dir('sub');
    execSync('git init -q', { cwd: nested });
    writeFileSync(join(nested, '.gitignore'), ignore);
    writeFileSync(join(nested, 'build.gradle'), '');
    const build = dir('sub', 'build');
    for (const file of ['app.apk', 'kept']) writeFileSync(join(build, file), 'x');
    for (const file of tracked) execSync(`git add -f ${file}`, { cwd: nested });

    expect((await existingBuildDirKindsAsync(root)).dirs).toEqual([build]);
    expect(await regenerableDirProblem(root, build, undefined)).toBe(reason);
  },
);

test('the project folder itself is never regenerable, even when git ignores every file in it', async () => {
  execSync('git init -q', { cwd: root });
  writeFileSync(join(root, '.git', 'info', 'exclude'), '*\n');
  writeFileSync(join(root, 'notes.txt'), 'x');

  expect(await regenerableDirProblem(root, root, undefined)).toBe('it is the project folder itself');
});

test('build output that the outer repository tracks stays when its folder becomes a repository of its own', async () => {
  execSync('git init -q', { cwd: root });
  writeFileSync(join(root, '.gitignore'), 'build/\n');
  const nested = dir('sub');
  const build = dir('sub', 'build');
  writeFileSync(join(build, 'kept'), 'x');
  execSync('git add -f sub/build/kept', { cwd: root });
  execSync('git init -q', { cwd: nested });
  writeFileSync(join(nested, '.gitignore'), 'build/\n');

  expect(await regenerableDirProblem(root, build, undefined)).toBe('it holds files git tracks');
});

test.skipIf(process.platform === 'win32').each([
  ['a git-ignored folder is deleted', 'out/cli', null],
  ['a folder git does not ignore stays', 'plain', 'it holds files git does not ignore'],
  ['a folder with a tracked file stays', 'out/tracked', 'it holds files git tracks'],
  ['a link stays', 'out/link', 'it is a link or not a folder'],
  ['a folder below a link stays', 'linked/inner', './linked is a link or not a folder'],
  ['a folder beside the checkout stays', '../outside', NOT_DECLARABLE],
  ['the checkout itself stays', '.', NOT_DECLARABLE],
  ['a dependency tree stays', 'web/node_modules/dep', NOT_DECLARABLE],
  [
    'a folder that holds a dependency tree stays',
    'out/bundle',
    'it holds a dependency tree: ./out/bundle/node_modules',
  ],
  ['a folder that holds another checkout stays', 'out/site', 'it holds a git checkout: ./out/site/pages'],
  ['a folder inside another checkout stays', 'out/site/pages/dist', './out/site/pages is a git checkout'],
  ['the keypair folder of a Cargo target/ stays', 'program/target/deploy', './program/target is a Cargo target/'],
  [
    'the Android template of a Godot project stays',
    'game/android/build',
    'only the plugin of ./game names build output there',
  ],
])('of the folders worktree.outputs declares, %s', async (_, entry, reason) => {
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'stim-outside-')));
  try {
    execSync('git init -q', { cwd: root });
    writeFileSync(join(root, '.gitignore'), '/out/\n/linked\n/program/target/\n/game/android/\n');
    writeFileSync(join(root, '.stim.json'), JSON.stringify({ worktree: { outputs: [entry] } }));
    for (const folder of ['out/cli', 'plain', 'out/tracked']) writeFileSync(join(dir(folder), 'file'), 'x');
    execSync('git add -f out/tracked', { cwd: root });
    for (const folder of [
      'out/bundle/node_modules',
      'out/site/pages/dist',
      'program/target/deploy',
      'game/android/build',
    ])
      dir(folder);
    for (const file of ['out/site/pages/.git', 'program/Cargo.toml', 'game/project.godot'])
      writeFileSync(join(root, file), '');
    mkdirSync(join(outside, 'inner'));
    symlinkSync(outside, join(root, 'out', 'link'));
    symlinkSync(outside, join(root, 'linked'));

    const { dirs, declared, refused = [] } = await existingBuildDirKindsAsync(root);
    const problems = await Promise.all(dirs.map((path) => regenerableDirProblem(root, path, undefined, declared)));

    expect(
      [...refused.map((output) => output.reason), ...problems].map((found) => found && found.replace(root, '.')),
    ).toEqual([reason]);
    expect(dirs.every((path) => isBuildDirPath(path))).toBe(true);
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});
