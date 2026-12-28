import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { swiftpmArtifactSnapshot } from '../integrations/swiftpm-artifact-inputs.ts';
import { getExecutor, resetExecutor, setExecutor } from '../exec.ts';
import { makeExecutor } from './_factories.ts';

let directory: string;
let roots: string[];
let firstRoot: string;
let secondRoot: string;
const visible = ['Package.swift', 'Package.resolved', 'Sources/App/main.swift', 'Development.plist'];
const generated = 'Sources/App/Generated.swift';
const framework = 'Libs/SDK.xcframework/macos-arm64/SDK.framework';
let ignored: string[];
const declaration = {
  complete: true,
  ignored: ['generated.json'],
  localFiles: ['private.txt'],
  environment: ['FLAVOR'],
};
const build = { product: 'App', infoPlist: 'Development.plist', resources: {}, assetCatalog: null };
const toolchain = { swift: 'Swift 6.3', sdk: '27A266', arch: 'arm64', xcode: 'Xcode 27' };

function write(root: string, path: string, content: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

beforeEach(() => {
  directory = realpathSync(mkdtempSync(join(tmpdir(), 'stim-swiftpm-inputs-')));
  process.env.STIM_HOME = join(directory, 'home');
  firstRoot = join(directory, 'one');
  secondRoot = join(directory, 'two');
  roots = [firstRoot, secondRoot];
  ignored = [generated];
  for (const root of roots) {
    for (const path of [...visible, generated, 'generated.json', 'private.txt']) write(root, path, `content:${path}`);
  }
  setExecutor(
    makeExecutor({
      runFile: (file, args, options) => {
        if (file === 'git' && args?.includes('rev-parse')) return options?.cwd ?? '';
        if (file === 'git' && args?.includes('-oi')) return ignored.join('\0') + '\0';
        if (file === 'swift')
          return JSON.stringify({
            dependencies: [],
            targets: [
              { type: 'executable', path: 'Sources/App', sources: ['Generated.swift'] },
              { type: 'binary', path: 'Libs/SDK.xcframework' },
            ],
          });
        if (file === 'git' && args?.includes('ls-files')) return visible.join('\0') + '\0';
        throw new Error(`Unexpected command ${file}`);
      },
    }),
  );
});

afterEach(() => {
  resetExecutor();
  delete process.env.STIM_HOME;
  rmSync(directory, { recursive: true, force: true });
});

const snapshot = (root: string, env: NodeJS.ProcessEnv = { FLAVOR: 'blue' }) =>
  swiftpmArtifactSnapshot(root, declaration, build, toolchain, env);

test('source, lockfile, ignored inputs, private files and declared environment each invalidate reuse', async () => {
  const root = firstRoot;
  let before = await snapshot(root);
  for (const path of ['Sources/App/main.swift', generated, 'Package.resolved', 'generated.json', 'private.txt']) {
    write(root, path, 'changed');
    const after = await snapshot(root);
    expect(after.hash).not.toBe(before.hash);
    before = after;
  }
  expect((await snapshot(root, { FLAVOR: 'red' })).hash).not.toBe(before.hash);
  expect((await snapshot(root, { FLAVOR: 'blue', UNDECLARED: 'not-an-input' })).hash).toBe(before.hash);
});

test.each(['Sources/App/include/Generated.hpp', 'Sources/App/module.modulemap', 'Package@swift-6.1.swift'])(
  'a change to ignored %s invalidates the app',
  async (path) => {
    ignored.push(path);
    write(firstRoot, path, 'first');
    const first = await snapshot(firstRoot);
    write(firstRoot, path, 'second');
    expect((await snapshot(firstRoot)).key).not.toBe(first.key);
  },
);

test.skipIf(process.platform === 'win32')('the cache hashes link text inside a local binary target', async () => {
  const current = framework + '/Versions/Current';
  for (const version of ['A', 'B']) {
    const path = framework + '/Versions/' + version + '/SDK';
    write(firstRoot, path, 'same bytes');
    ignored.push(path);
  }
  ignored.push(current);
  const link = join(firstRoot, current);
  symlinkSync('A', link);
  const first = await snapshot(firstRoot);
  rmSync(link);
  symlinkSync('B', link);
  expect((await snapshot(firstRoot)).key).not.toBe(first.key);
});

describe.skipIf(process.platform === 'win32')('links leaving a local binary target', () => {
  test.each([
    ['outside the repository', () => join(secondRoot, 'private.txt')],
    ['at an ignored file that is not an input', () => join(firstRoot, 'private.txt')],
    ['at an excluded file inside the target', () => join(firstRoot, framework, '.env')],
  ])('a binary target link pointing %s is not cached', async (_where, destination) => {
    const link = framework + '/Versions/A/SDK';
    write(firstRoot, framework + '/Versions/A/Info.plist', 'plist');
    write(firstRoot, framework + '/.env', 'secret');
    ignored.push(link, framework + '/.env');
    symlinkSync(relative(dirname(join(firstRoot, link)), destination()), join(firstRoot, link));
    await expect(snapshot(firstRoot)).rejects.toThrow('links outside its local binary target');
  });
});

test.each([false, true])('failed SwiftPM discovery never certifies a cache identity, cancelled=%s', async (cancel) => {
  const controller = new AbortController();
  const executor = getExecutor();
  const original = executor.runFileAsync.bind(executor);
  const describe = vi.spyOn(executor, 'runFileAsync').mockImplementation(async (file, args, options) => {
    if (file !== 'swift') return original(file, args, options);
    if (cancel) controller.abort(new Error('cancelled'));
    throw new Error('Swift unavailable');
  });
  onTestFinished(() => describe.mockRestore());
  await expect(
    swiftpmArtifactSnapshot(firstRoot, declaration, build, toolchain, {}, controller.signal),
  ).rejects.toThrow(cancel ? 'cancelled' : 'Swift unavailable');
});

test('compiler, SDK, architecture and selected product independently invalidate reuse', async () => {
  const root = firstRoot;
  const before = await snapshot(root);
  for (const key of ['swift', 'sdk', 'arch', 'xcode'] as const) {
    expect(
      (await swiftpmArtifactSnapshot(root, declaration, build, { ...toolchain, [key]: 'other' }, {})).hash,
    ).not.toBe((await swiftpmArtifactSnapshot(root, declaration, build, toolchain, {})).hash);
  }
  expect(
    (await swiftpmArtifactSnapshot(root, declaration, { ...build, product: 'Other' }, toolchain, { FLAVOR: 'blue' }))
      .hash,
  ).not.toBe(before.hash);
});

test('a missing complete declaration refuses reusable artifacts', async () => {
  await expect(swiftpmArtifactSnapshot(firstRoot, undefined, build, toolchain, {})).rejects.toThrow('complete: true');
});

test('declared bundled resources are hashed even when Git ignores them', async () => {
  const root = firstRoot;
  write(root, 'assets/image', 'one');
  const withResources = { ...build, resources: { Images: 'assets' } };
  const first = await swiftpmArtifactSnapshot(root, declaration, withResources, toolchain, {});
  write(root, 'assets/image', 'two');
  expect((await swiftpmArtifactSnapshot(root, declaration, withResources, toolchain, {})).hash).not.toBe(first.hash);
});

test('ignored input declarations cannot escape the repository or include whole directories', async () => {
  for (const path of ['../outside', '/absolute', '.git/config', 'Sources']) {
    await expect(
      swiftpmArtifactSnapshot(firstRoot, { ...declaration, ignored: [path] }, build, toolchain, {}),
    ).rejects.toThrow(/SwiftPM/);
  }
});

test.skipIf(process.platform === 'win32')('symlink source inputs cannot silently follow another tree', async () => {
  const root = firstRoot;
  rmSync(join(root, 'Sources/App/main.swift'));
  symlinkSync(join(secondRoot, 'Sources/App/main.swift'), join(root, 'Sources/App/main.swift'));
  await expect(snapshot(root)).rejects.toThrow('symbolic link');
});

test('cancellation interrupts fingerprinting instead of publishing an identity', async () => {
  const controller = new AbortController();
  controller.abort(new Error('cancelled'));
  await expect(
    swiftpmArtifactSnapshot(firstRoot, declaration, build, toolchain, {}, controller.signal),
  ).rejects.toThrow('cancelled');
});
