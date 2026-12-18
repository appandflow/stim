import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { getExecutor, resetExecutor, setExecutor } from '../exec.ts';
import { surveyToolchains } from '../stimd/passes/toolchains.ts';
import { cleanToolCache } from '../stimd/passes/unowned.ts';
import { saveConfig, upsertProject } from '../workspace/config.ts';
import * as runningFrom from '../workspace/running-from.ts';

const posixModes = process.getuid?.() !== 0 && process.platform !== 'win32';

let home = '';
let opened: string[] | null = [];
const calls: string[][] = [];

function write(path: string, text = '') {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

const nvm = () => join(home, '.nvm', 'versions', 'node');
const rustup = () => join(home, '.cargo', 'bin', 'rustup');

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'stim-toolchains-')));
  vi.stubEnv('HOME', home);
  vi.stubEnv('STIM_HOME', undefined);
  vi.stubEnv('NVM_DIR', join(home, '.nvm'));
  vi.stubEnv('RUSTUP_HOME', join(home, '.rustup'));
  vi.stubEnv('CARGO_HOME', join(home, '.cargo'));
  vi.stubEnv('ANDROID_HOME', join(home, 'sdk'));
  saveConfig({ version: 2, projects: {}, repos: {} });
  for (const version of ['v18.0.0', 'v20.1.0', 'v22.1.0', 'v22.2.0', 'v24.0.0'])
    write(join(nvm(), version, 'bin', 'node'));
  for (const name of ['npm', 'corepack'])
    mkdirSync(join(nvm(), 'v20.1.0', 'lib', 'node_modules', name), { recursive: true });
  mkdirSync(join(nvm(), 'v18.0.0', 'lib', 'node_modules', 'eas-cli'), { recursive: true });
  write(join(home, '.nvm', 'alias', 'default'), '24\n');
  for (const name of ['1.97', '1.97.0', 'nightly-2026-08-21', 'nightly', 'stable'])
    mkdirSync(join(home, '.rustup', 'toolchains', `${name}-aarch64-apple-darwin`), { recursive: true });
  write(join(home, '.rustup', 'settings.toml'), 'version = "12"\ndefault_toolchain = "stable-aarch64-apple-darwin"\n');
  write(rustup());
  for (const version of ['25.1.8937393', '27.1.12297006'])
    mkdirSync(join(home, 'sdk', 'ndk', version), { recursive: true });
  const appA = join(home, 'app-a');
  write(join(appA, '.nvmrc'), '22\n');
  write(join(appA, 'rust-toolchain.toml'), '[toolchain]\nchannel = "1.97.0"\n');
  write(join(appA, 'android', 'build.gradle'), 'buildscript {\n  ext {\n    ndkVersion = "27.1.12297006"\n  }\n}\n');
  upsertProject(appA, {});
  const appB = join(home, 'app-b');
  write(join(appB, 'rust-toolchain'), 'nightly\n');
  upsertProject(appB, {});
  opened = [];
  vi.spyOn(runningFrom, 'readOpenExecutablesAsync').mockImplementation(async () => opened);
  calls.length = 0;
  setExecutor({
    ...getExecutor(),
    runFileAsync: async (file, args = []) => {
      calls.push([file, ...args]);
      return file === 'du' ? `4\t${args.at(-1)}\n` : '';
    },
    runFileQuietAsync: async (file) =>
      file === 'ps' ? `${process.pid} node vitest\n` : file === 'lsof' ? `p${process.pid}\nn/\n` : null,
    findExecutable: () => null,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  resetExecutor();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const planned = async () =>
  (await surveyToolchains()).map(({ cache, kept }) => ({
    dir: cache.paths[0]?.slice(home.length + 1),
    command: cache.command,
    kept,
  }));

test('plans the versions no known project, alias, default, process or global package names, and keeps the rest', async () => {
  const toolchain = (name: string) => ({
    dir: `.rustup/toolchains/${name}`,
    command: [rustup(), 'toolchain', 'uninstall', name],
    kept: null,
  });
  expect(await planned()).toEqual([
    { dir: '.nvm/versions/node/v20.1.0', command: null, kept: null },
    { dir: '.nvm/versions/node/v22.1.0', command: null, kept: null },
    toolchain('1.97-aarch64-apple-darwin'),
    toolchain('nightly-2026-08-21-aarch64-apple-darwin'),
    { dir: 'sdk/ndk/25.1.8937393', command: null, kept: null },
  ]);

  opened = [join(nvm(), 'v20.1.0', 'bin', 'node')];
  expect((await planned())[0]).toEqual({
    dir: '.nvm/versions/node/v20.1.0',
    command: null,
    kept: expect.stringContaining('a process uses it'),
  });
});

test('removing a Node version deletes its directory unless a process opened it since, and a rustup toolchain goes through rustup', async () => {
  const plans = await surveyToolchains();
  const node = plans.find(({ cache }) => cache.paths[0]?.endsWith('v20.1.0'));
  const rust = plans.find(({ cache }) => cache.tool === 'rustup');
  if (!node || !rust) throw new Error('missing plans');

  opened = [join(nvm(), 'v20.1.0', 'bin', 'node')];
  expect((await cleanToolCache(node, true)).outcome).toBe('kept');
  expect(existsSync(join(nvm(), 'v20.1.0'))).toBe(true);
  opened = [];
  expect((await cleanToolCache(node, true)).outcome).toBe('done');
  expect(existsSync(join(nvm(), 'v20.1.0'))).toBe(false);
  expect(existsSync(join(nvm(), 'v22.1.0'))).toBe(true);
  await cleanToolCache(rust, true);
  expect(calls.filter(([file]) => file === rustup())).toEqual([
    [rustup(), 'toolchain', 'uninstall', '1.97-aarch64-apple-darwin'],
  ]);
});

describe.skipIf(!posixModes)('an unreadable file that may pin a version', () => {
  test.each([
    { file: join('app-a', 'rust-toolchain.toml'), blocked: '.rustup' },
    { file: join('.nvm', 'alias', 'default'), blocked: '.nvm' },
    { file: join('app-a', '.nvmrc'), blocked: '.nvm' },
  ])('$file keeps every version of that tool only', async ({ file, blocked }) => {
    const path = join(home, file);
    chmodSync(path, 0o000);
    try {
      const plans = await planned();
      const tool = plans.filter(({ dir }) => dir?.startsWith(blocked)).map(({ kept }) => kept);
      expect(tool.length).toBeGreaterThan(0);
      expect(tool).toEqual(tool.map(() => expect.stringContaining(`${path} cannot be read`)));
      expect(plans.filter(({ dir }) => !dir?.startsWith(blocked)).map(({ kept }) => kept)).toEqual([null, null, null]);
    } finally {
      chmodSync(path, 0o644);
    }
  });
});

test.each([
  { platform: 'linux' as const, proc: true, lsof: null, paths: ['/opt/node/bin/node'] },
  { platform: 'linux' as const, proc: false, lsof: null, paths: null },
  {
    platform: 'darwin' as const,
    proc: false,
    lsof: 'p4242\nftxt\nn/opt/node/bin/node\n',
    paths: ['/opt/node/bin/node'],
  },
  { platform: 'darwin' as const, proc: false, lsof: null, paths: null },
])('open executables on $platform, listable: $paths', async ({ platform, proc, lsof, paths }) => {
  vi.mocked(runningFrom.readOpenExecutablesAsync).mockRestore();
  const root = join(home, 'proc');
  if (proc) {
    mkdirSync(join(root, '4242'), { recursive: true });
    symlinkSync('/opt/node/bin/node', join(root, '4242', 'exe'));
    mkdirSync(join(root, '4243'), { recursive: true });
    mkdirSync(join(root, 'self'), { recursive: true });
  }
  setExecutor({ ...getExecutor(), runFileQuietAsync: async (file) => (file === 'lsof' ? lsof : null) });
  expect(await runningFrom.readOpenExecutablesAsync(undefined, platform, root)).toEqual(paths);
});
