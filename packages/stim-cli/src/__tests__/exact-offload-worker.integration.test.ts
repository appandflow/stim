import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { readCreatedDevices, recordCreatedDevice } from '../devices/created-devices.ts';
import { createOwnedIosSim } from '../devices/ios.ts';
import { deleteOwnedIosSimNow, teardownOwnedIosSim } from '../devices/teardown.ts';
import { runOffloadWorker } from '../job/offload/worker.ts';
import { manifestDigest } from '../offload/manifest.ts';
import { sourceManifest } from '../offload/native-source.ts';
import { pluginInstallFolder } from '@stim-cli/core/state';
import { installKnownPlugin, knownPluginVersion } from './_plugin-fixture.ts';

vi.mock('../devices/ios.ts', async (actual) => ({
  ...(await actual<typeof import('../devices/ios.ts')>()),
  createOwnedIosSim: vi.fn<typeof import('../devices/ios.ts').createOwnedIosSim>(async () => ({
    udid: 'PROBE-SIM',
    name: 'stim-probe',
    deviceType: null,
    runtime: null,
  })),
  bootIosSim: vi.fn<typeof import('../devices/ios.ts').bootIosSim>(async () => {}),
  listAllIosSimsAsync: vi.fn<typeof import('../devices/ios.ts').listAllIosSimsAsync>(async () => [
    {
      udid: 'LEFT-BY-A-STOPPED-BUILD',
      name: 'stim-exact-left',
      state: 'Booted',
      runtime: 'com.apple.CoreSimulator.SimRuntime.iOS-27-0',
      deviceTypeIdentifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17',
      available: true,
    },
  ]),
}));
vi.mock('../engine/device-capacity.ts', async (actual) => ({
  ...(await actual<typeof import('../engine/device-capacity.ts')>()),
  withDeviceBootAdmission: vi.fn<(device: unknown, boot: () => Promise<unknown>) => Promise<unknown>>(
    async (_device, boot) => boot(),
  ),
}));
vi.mock('../devices/teardown.ts', async (actual) => ({
  ...(await actual<typeof import('../devices/teardown.ts')>()),
  teardownOwnedIosSim: vi.fn<typeof import('../devices/teardown.ts').teardownOwnedIosSim>(async () => ({
    status: 'torn-down',
  })),
  deleteOwnedIosSimNow: vi.fn<typeof import('../devices/teardown.ts').deleteOwnedIosSimNow>(() => true),
}));

let root: string;
let home: string;
let sha: string;
const saved = { ...process.env };
const stdin = Object.getOwnPropertyDescriptor(process, 'stdin');

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
    },
  }).trim();
}

function write(path: string, text: string, mode = 0o644): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  chmodSync(path, mode);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'stim-exact-worker-'));
  home = join(root, 'user');
  write(join(home, '.bun-1.4.2', 'bin', 'bun'), '#!/bin/sh\necho 1.4.2\n', 0o755);
  write(join(home, '.cargo', 'bin', 'rustup'), '#!/bin/sh\necho aarch64-apple-ios-sim\n', 0o755);
  mkdirSync(join(home, '.cargo', 'hermes-lean-sys'));
  const pins = join(home, '.exact', 'exact2', 'pending');
  write(join(pins, 'scripts', 'app-cli.mjs'), '');
  write(join(pins, 'rust-toolchain.toml'), '[toolchain]\nchannel = "1.97.0"\n');
  write(join(pins, 'node_modules', 'tool.js'), '');
  write(join(pins, '.gitignore'), 'node_modules/\n');
  git(pins, 'init', '-q');
  git(pins, 'add', '.');
  git(pins, 'commit', '-q', '-m', 'pin');
  sha = git(pins, 'rev-parse', 'HEAD');
  execFileSync('mv', [pins, join(home, '.exact', 'exact2', sha)]);
  Object.assign(process.env, {
    HOME: home,
    STIM_HOME: join(root, 'stim-home'),
    BUN: '/elsewhere/bun',
    CARGO_TARGET_DIR: '/elsewhere/target',
    RUSTC_WRAPPER: '',
    EXACT_SIM: 'SOMEONE-ELSES-SIM',
    EXACT_PORT: '9999',
    API_URL: 'worker-value',
  });
  installKnownPlugin('exact', join(root, 'stim-home'));
});

afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  if (stdin) Object.defineProperty(process, 'stdin', stdin);
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

/** Runs the worker's build mode on the files under `client`, as stim-server hands it a synced manifest. */
async function build(
  files: Record<string, string>,
  {
    project = '',
    env = {},
    link = null,
    links = {},
  }: { project?: string; env?: Record<string, string>; link?: string | null; links?: Record<string, string> } = {},
): Promise<{ result: Record<string, unknown>; area: string; records: Record<string, unknown>[] }> {
  const client = join(root, 'client');
  const blobs = join(root, 'blobs');
  for (const [path, text] of Object.entries(files))
    write(join(client, path), text, path.endsWith('exact.mjs') ? 0o755 : 0o644);
  for (const [path, target] of Object.entries(links)) {
    mkdirSync(dirname(join(client, path)), { recursive: true });
    symlinkSync(target, join(client, path));
  }
  git(client, 'init', '-q');
  git(client, 'add', '.');
  const manifest = await sourceManifest(client);
  for (const { path, kind, sha256 } of manifest) {
    const text = kind === 'link' ? readlinkSync(join(client, path)) : readFileSync(join(client, path), 'utf8');
    write(join(blobs, sha256.slice(0, 2), sha256), text);
  }
  const pins = { exact2: sha, bun: '1.4.2', rust: '1.97.0', checkout: sha, url: null };
  const plugin = {
    id: 'exact',
    package: '@stim-cli/plugin-exact',
    version: knownPluginVersion('exact'),
    integrity: `sha512-@stim-cli/plugin-exact@${knownPluginVersion('exact')}`,
    pins,
    payload: { env },
    checkout: { name: project ? 'app' : 'shop-app', sibling: link },
  };
  const area = join(root, 'area');
  mkdirSync(area, { recursive: true });
  const job = {
    job: 'job-1',
    area,
    blobs,
    manifest,
    platform: 'ios',
    macos: null,
    swiftpmCache: join(root, 'swiftpm'),
    sccacheDir: join(root, 'host-home', 'cache', 'sccache.noindex'),
    project,
    isExpo: false,
    configuration: null,
    scheme: null,
    runtime: null,
    android: null,
    expectedFingerprint: manifestDigest(manifest),
    plugin,
    pluginInstall: join(
      root,
      'stim-home',
      'plugins',
      pluginInstallFolder('@stim-cli/plugin-exact', knownPluginVersion('exact')),
    ),
    optimizations: null,
    compat: 5,
  };
  Object.defineProperty(process, 'stdin', {
    value: Readable.from([Buffer.from(JSON.stringify(job))]),
    configurable: true,
  });
  const lines: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    lines.push(String(chunk));
    return true;
  });
  await runOffloadWorker('build');
  const records = lines.map((line) => JSON.parse(line));
  const result = records.find((each) => each.type === 'result');
  if (result.code === 'worker-crashed') throw new Error(String(result.message));
  return { result, area, records };
}

const LAUNCHER = '#!/bin/sh\n# ensureBun("1.4.2")\nenv > env-seen.txt\nexit 3\n';

const packages = JSON.stringify({ dependencies: { '@exact/in-app-browser': '1.0.0' } });

test('Exact can load an app package installed by the pinned Bun in the named checkout', async () => {
  process.env.STIM_ACCESS_TICKET = 'worker-only';
  write(
    join(home, '.bun-1.4.2', 'bin', 'bun'),
    `#!/bin/sh
if [ "$1" = --version ]; then echo 1.4.2; exit; fi
[ "$*" = "install --frozen-lockfile" ] && [ "$CI" = 1 ] && [ -z "$STIM_ACCESS_TICKET" ] || exit 2
mkdir -p node_modules/@exact/in-app-browser
echo installed > node_modules/@exact/in-app-browser/index.js
`,
    0o755,
  );
  const { area } = await build({
    'app.json': '{}',
    'exact.mjs': '#!/bin/sh\ncat node_modules/@exact/in-app-browser/index.js > loaded\n',
    'package.json': packages,
    'bun.lock': 'locked',
  });
  expect(readFileSync(join(area, 'src', 'loaded'), 'utf8').trim()).toBe('installed');
});

test('a nested Exact app uses the workspace npm lockfile for an offline install', async () => {
  process.env.npm_config_offline = 'true';
  process.env.npm_config_cache = join(root, 'npm-cache');
  const workspace = { name: 'shop', version: '1.0.0', dependencies: { tool: 'file:tool' } };
  const { area } = await build(
    {
      'package.json': JSON.stringify(workspace),
      'package-lock.json': JSON.stringify({
        ...workspace,
        lockfileVersion: 3,
        packages: {
          '': workspace,
          'node_modules/tool': { resolved: 'tool', link: true },
          tool: { version: '1.0.0' },
        },
      }),
      'tool/package.json': JSON.stringify({ name: 'tool', version: '1.0.0' }),
      'apps/shop/package.json': JSON.stringify({ dependencies: { tool: '1.0.0' } }),
      'apps/shop/app.json': '{}',
      'apps/shop/exact.mjs': '#!/bin/sh\nnode -p "require(\'tool/package.json\').version" > loaded\n',
    },
    { project: 'apps/shop' },
  );
  expect(readFileSync(join(area, 'src', 'apps/shop', 'loaded'), 'utf8').trim()).toBe('1.0.0');
});

test('a failed frozen install reports the command and error before any simulator or build starts', async () => {
  vi.mocked(createOwnedIosSim).mockClear();
  write(
    join(home, '.bun-1.4.2', 'bin', 'bun'),
    '#!/bin/sh\nif [ "$1" = --version ]; then echo 1.4.2; exit; fi\necho "lockfile would change"\nexit 1\n',
    0o755,
  );
  const { result, area } = await build({
    'app.json': JSON.stringify({ modules: ['shop-map'] }),
    'exact.mjs': LAUNCHER,
    'package.json': packages,
    'bun.lockb': 'stale',
  });
  expect(result).toMatchObject({
    ok: false,
    code: 'deps-failed',
    message: /bun install --frozen-lockfile[\s\S]*lockfile would change/,
  });
  expect(vi.mocked(createOwnedIosSim)).not.toHaveBeenCalled();
  expect(existsSync(join(area, 'src', 'env-seen.txt'))).toBe(false);
});

test('Exact refuses an unpinned install when the synced app declares packages without a lockfile', async () => {
  const { result } = await build({ 'app.json': '{}', 'exact.mjs': LAUNCHER, 'package.json': packages });
  expect(result).toMatchObject({ ok: false, code: 'deps-failed', message: expect.stringContaining('lockfile') });
});

test.skipIf(process.platform === 'win32')(
  'Exact refuses a lockfile symlink pointing outside the synced checkout',
  async () => {
    vi.mocked(createOwnedIosSim).mockClear();
    const outsideLock = join(root, 'outside-bun.lock');
    const ranBun = join(root, 'ran-bun');
    write(outsideLock, 'outside-locked');
    write(
      join(home, '.bun-1.4.2', 'bin', 'bun'),
      `#!/bin/sh\nif [ "$1" = --version ]; then echo 1.4.2; exit; fi\ntouch "${ranBun}"\nexit 9\n`,
      0o755,
    );
    const { result, area } = await build(
      { 'app.json': JSON.stringify({ modules: ['shop-map'] }), 'exact.mjs': LAUNCHER, 'package.json': packages },
      { links: { 'bun.lock': outsideLock } },
    );
    expect(result).toMatchObject({ ok: false, code: 'deps-failed', message: expect.stringContaining('lockfile') });
    expect(existsSync(ranBun)).toBe(false);
    expect(vi.mocked(createOwnedIosSim)).not.toHaveBeenCalled();
    expect(existsSync(join(area, 'src', 'env-seen.txt'))).toBe(false);
  },
);

test('the worker returns the missing Hermes bundle and its install command', async () => {
  const checkout = '/worker/repos/shop-app-checkout/exact2';
  const target = 'aarch64-apple-ios-sim';
  const missing = `the pinned Hermes bundle for ${target} is not installed: \`bun ${checkout}/scripts/exact.mjs setup\` installs it and the rest a native build needs (a copied checkout or a fresh HOME needs it too); this bundle alone:`;
  const install = `cargo run --manifest-path ${checkout}/vendor/ibex/crates/hermes-lean-sys-installer/Cargo.toml -- --target ${target}`;
  const { result } = await build({
    'app.json': '{}',
    'exact.mjs': `#!/bin/sh
# ensureBun("1.4.2")
cat >&2 <<'EOF'
${missing}
  ${install}
exact: if this was unclear or slow, tell the exact2 team in one line: bun exact.mjs feedback note "<what happened>"
EOF
exit 1
`,
  });
  expect(result).toMatchObject({
    ok: false,
    code: 'exact-build-failed',
    message: `${missing} | ${install}`,
  });
});

test('the worker runs Exact without the simulator, the worker caches or Exact settings of its own environment', async () => {
  const { result, area, records } = await build(
    { 'exact.mjs': LAUNCHER, 'app.json': JSON.stringify({ env: ['API_URL', 'STORE_ID'] }) },
    { env: { API_URL: 'client-value' } },
  );
  expect(JSON.stringify(records)).toContain('Exact Debug with exact.mjs');
  expect(result).toMatchObject({
    ok: false,
    code: 'exact-build-failed',
    message: 'The Exact build with exact.mjs failed.',
  });
  expect(lstatSync(join(area, 'src')).isSymbolicLink()).toBe(true);
  const seen = Object.fromEntries(
    readFileSync(join(area, 'checkout', 'shop-app', 'env-seen.txt'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  );
  expect(seen).toMatchObject({ API_URL: 'client-value', EXACT2: join(home, '.exact', 'exact2', sha) });
  for (const name of ['BUN', 'CARGO_TARGET_DIR', 'EXACT_SIM', 'EXACT_PORT', 'STORE_ID'])
    expect(seen).not.toHaveProperty(name);
});

test.skipIf(process.platform === 'win32')('offloaded Exact uses the worker compiler cache', async () => {
  const bin = join(home, 'bin');
  write(join(bin, 'sccache'), '#!/bin/sh\n[ "$1" = "--start-server" ]\n', 0o755);
  process.env.PATH = `${bin}${delimiter}${process.env.PATH}`;
  delete process.env.RUSTC_WRAPPER;
  const { area } = await build({ 'exact.mjs': LAUNCHER, 'app.json': '{}' });
  const env = readFileSync(join(area, 'checkout', 'shop-app', 'env-seen.txt'), 'utf8').split('\n');
  expect(env).toContain(`RUSTC_WRAPPER=${join(bin, 'sccache')}`);
  expect(env).toContain(`SCCACHE_DIR=${join(root, 'host-home', 'cache', 'sccache.noindex')}`);
});

test('an Exact app that declares native modules builds next to a simulator the build owns, deleted after', async () => {
  vi.mocked(teardownOwnedIosSim).mockClear();
  recordCreatedDevice('ios', 'LEFT-BY-A-STOPPED-BUILD');
  recordCreatedDevice('ios', 'DELETED-BEFORE-ITS-LEDGER-ENTRY');
  const { result, area } = await build({
    'exact.mjs': LAUNCHER,
    'app.json': JSON.stringify({ modules: ['shop-map'] }),
  });
  expect(result).toMatchObject({ ok: false, code: 'exact-build-failed' });
  expect(readFileSync(join(area, 'checkout', 'shop-app', 'env-seen.txt'), 'utf8')).toContain('EXACT_SIM=PROBE-SIM\n');
  expect(vi.mocked(teardownOwnedIosSim).mock.calls).toEqual([
    ['LEFT-BY-A-STOPPED-BUILD', { del: true }],
    ['PROBE-SIM', { del: true }],
  ]);
  expect([...readCreatedDevices().ios]).toEqual(['LEFT-BY-A-STOPPED-BUILD']);
});

test("the app's relative path to exact2 holds a checkout of the pinned commit inside the build area", async () => {
  const placed = (dir: string) => {
    expect(lstatSync(dir).isDirectory()).toBe(true);
    expect(git(dir, 'rev-parse', 'HEAD')).toBe(sha);
    expect(existsSync(join(dir, 'scripts', 'app-cli.mjs'))).toBe(true);
    expect(existsSync(join(dir, 'node_modules', 'tool.js'))).toBe(true);
  };
  const { result, area } = await build(
    { 'exact.mjs': LAUNCHER, 'app.json': '{}' },
    { link: '../../.exact/exact2/scroll-zoom' },
  );
  expect(result).toMatchObject({ ok: false, code: 'exact-build-failed' });
  const at = join(realpathSync(area), '.exact', 'exact2', 'scroll-zoom');
  placed(at);
  expect(readFileSync(join(area, 'checkout', 'shop-app', 'env-seen.txt'), 'utf8')).toContain(`EXACT2=${at}\n`);
  writeFileSync(join(at, 'scripts', 'app-cli.mjs'), 'edited');
  await build({ 'exact.mjs': LAUNCHER, 'app.json': '{}' }, { link: '../../.exact/exact2/scroll-zoom' });
  expect(readFileSync(join(at, 'scripts', 'app-cli.mjs'), 'utf8')).toBe('');
  writeFileSync(join(at, 'scripts', 'app-cli.mjs'), 'edited');
  writeFileSync(join(at, '.git', 'index.lock'), '');
  await build({ 'exact.mjs': LAUNCHER, 'app.json': '{}' }, { link: '../../.exact/exact2/scroll-zoom' });
  placed(at);
  expect(readFileSync(join(at, 'scripts', 'app-cli.mjs'), 'utf8')).toBe('');

  const sibling = await build({ 'exact.mjs': LAUNCHER, 'app.json': '{}' }, { link: '../exact2' });
  expect(sibling.result).toMatchObject({ ok: false, code: 'exact-build-failed' });
  placed(join(area, 'checkout', 'exact2'));

  const worktree = await build(
    { 'exact.mjs': LAUNCHER, 'app.json': '{}' },
    { link: '../../../../.exact/exact2/scroll-zoom' },
  );
  expect(worktree.result).toMatchObject({ ok: false, code: 'exact-build-failed' });
  expect(readlinkSync(join(area, 'src'))).toBe(join('checkout', 'up', 'up', 'shop-app'));
  expect(existsSync(join(area, 'src', 'env-seen.txt'))).toBe(true);
  placed(at);

  mkdirSync(join(area, 'checkout', 'stray'));
  for (const link of ['../../src/x', '../../home/exact2', '../stray'])
    expect((await build({ 'exact.mjs': LAUNCHER, 'app.json': '{}' }, { link })).result).toMatchObject({
      ok: false,
      code: 'exact-tools',
      message: /cannot place inside its build area|not an Exact checkout this machine made/,
    });
});

test('an interrupted sibling refresh restores node_modules on the next build for the same commit', async () => {
  const { area } = await build(
    { 'exact.mjs': LAUNCHER, 'app.json': '{}' },
    { link: '../../.exact/exact2/scroll-zoom' },
  );
  const at = join(realpathSync(area), '.exact', 'exact2', 'scroll-zoom');
  expect(git(at, 'rev-parse', 'HEAD')).toBe(sha);
  rmSync(join(at, 'node_modules'), { recursive: true, force: true });
  git(at, 'config', 'stim.exact2-refreshing', '1');
  await build({ 'exact.mjs': LAUNCHER, 'app.json': '{}' }, { link: '../../.exact/exact2/scroll-zoom' });
  expect(existsSync(join(at, 'node_modules', 'tool.js'))).toBe(true);
  expect(git(at, 'config', '--local', '--list')).not.toContain('stim.exact2-refreshing');
}, 20_000);

test('the worker refuses a setting app.json does not declare', async () => {
  const { result } = await build(
    { 'exact.mjs': LAUNCHER, 'app.json': JSON.stringify({ env: ['API_URL'] }) },
    { env: { PATH: '/tmp/evil' } },
  );
  expect(result).toMatchObject({ ok: false, code: 'bad-request' });
});

test('a build that ends before it compiles still deletes the simulator an earlier build left', async () => {
  vi.mocked(teardownOwnedIosSim).mockClear();
  recordCreatedDevice('ios', 'LEFT-BY-A-STOPPED-BUILD');
  const { result } = await build(
    { 'exact.mjs': LAUNCHER, 'app.json': JSON.stringify({ env: ['API_URL'] }) },
    { env: { PATH: '/tmp/evil' } },
  );
  expect(result).toMatchObject({ ok: false, code: 'bad-request' });
  expect(vi.mocked(teardownOwnedIosSim).mock.calls).toEqual([['LEFT-BY-A-STOPPED-BUILD', { del: true }]]);
});

test('an Exact app in a subdirectory builds in the plain checkout, which already carries its folder name', async () => {
  const project = 'apps/\u5e97';
  const { result, area } = await build(
    { [`${project}/exact.mjs`]: LAUNCHER, [`${project}/app.json`]: '{}' },
    { project },
  );
  expect(result).toMatchObject({ ok: false, code: 'exact-build-failed' });
  expect(lstatSync(join(area, 'src')).isDirectory()).toBe(true);
  expect(readdirSync(area)).not.toContain('checkout');
  expect(existsSync(join(area, 'src', project, 'env-seen.txt'))).toBe(true);
});

test('a build cancelled while its simulator is being created deletes that simulator before it reports', async () => {
  vi.mocked(deleteOwnedIosSimNow).mockClear();
  vi.mocked(createOwnedIosSim).mockImplementationOnce(async () => {
    await new Promise((resolve) => setImmediate(resolve));
    process.emit('SIGTERM');
    await new Promise((resolve) => setImmediate(resolve));
    return { udid: 'RACE-SIM', name: 'stim-exact-race', deviceType: null, runtime: null };
  });
  void build({ 'exact.mjs': LAUNCHER, 'app.json': JSON.stringify({ modules: ['shop-map'] }) });
  const reported = await vi.waitFor(
    () => {
      const index = vi
        .mocked(process.stdout.write)
        .mock.calls.findIndex(([chunk]) => String(chunk).includes('"code":"cancelled"'));
      if (index < 0) throw new Error('no cancelled result yet');
      return vi.mocked(process.stdout.write).mock.invocationCallOrder[index];
    },
    { timeout: 10_000 },
  );
  expect(vi.mocked(deleteOwnedIosSimNow).mock.calls).toEqual([['RACE-SIM', 1500]]);
  expect(vi.mocked(deleteOwnedIosSimNow).mock.invocationCallOrder[0]).toBeLessThan(reported ?? 0);
});
