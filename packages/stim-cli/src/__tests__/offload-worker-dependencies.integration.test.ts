import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { runOffloadWorker } from '../job/offload/worker.ts';
import { sourceManifest } from '../offload/native-source.ts';

let root: string;
const saved = { ...process.env };
const stdin = Object.getOwnPropertyDescriptor(process, 'stdin');

function write(path: string, text: string, mode = 0o644): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  chmodSync(path, mode);
}

function git(dir: string, ...args: string[]): void {
  execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore' });
}

/** The installs the fake yarn ran, each as `<install folder> <whether node_modules was there>`. */
const installs = () =>
  existsSync(join(root, 'installs.log')) ? readFileSync(join(root, 'installs.log'), 'utf8').trim().split('\n') : [];

/** Runs a worker test job for `project` on `files` and `links`, as stim-server hands the worker a synced manifest. */
async function testJob(
  files: Record<string, string>,
  project = '.',
  ok = true,
  links: Record<string, string> = {},
  testKind?: 'rust',
): Promise<string> {
  const client = join(root, 'client');
  rmSync(client, { recursive: true, force: true });
  for (const [path, text] of Object.entries(files)) write(join(client, path), text);
  for (const [path, target] of Object.entries(links)) symlinkSync(target, join(client, path));
  git(client, 'init', '-q');
  git(client, 'add', '.');
  const blobs = join(root, 'blobs');
  const manifest = await sourceManifest(client);
  for (const { path, sha256, kind } of manifest)
    write(
      join(blobs, sha256.slice(0, 2), sha256),
      kind === 'link' ? readlinkSync(join(client, path)) : readFileSync(join(client, path), 'utf8'),
    );
  const job = {
    area: join(root, 'area'),
    blobs,
    manifest,
    dir: project,
    argv: testKind === 'rust' ? ['/client/cargo', 'test'] : [process.execPath, '-e', ''],
    kind: testKind,
    sccacheDir: join(root, 'host-home', 'cache', 'sccache.noindex'),
    script: null,
    manager: 'yarn',
    extra: [],
    cores: 1,
    slots: 1,
    fixed: 1,
  };
  mkdirSync(job.area, { recursive: true });
  Object.defineProperty(process, 'stdin', {
    value: Readable.from([Buffer.from(JSON.stringify(job))]),
    configurable: true,
  });
  const lines: string[] = [];
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    lines.push(String(chunk));
    return true;
  });
  await runOffloadWorker('test');
  spy.mockRestore();
  const records = lines.map((line) => JSON.parse(line));
  const result = records.find((each) => each.type === 'result');
  expect(result).toMatchObject(ok ? { ok } : { ok, code: 'deps-failed' });
  return records
    .filter((each) => each.type === 'output' && each.stream === 'stdout')
    .map((each) => Buffer.from(each.data, 'base64').toString())
    .join('');
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'stim-worker-deps-'));
  write(
    join(root, 'bin', 'yarn'),
    `#!/bin/sh\n[ -d node_modules ] && had=kept || had=fresh\necho "$PWD $had" >> ${JSON.stringify(join(root, 'installs.log'))}\nmkdir -p node_modules\n[ ! -e ${JSON.stringify(join(root, 'fail'))} ]\n`,
    0o755,
  );
  process.env.PATH = `${join(root, 'bin')}${delimiter}${process.env.PATH}`;
  process.env.STIM_HOME = join(root, 'stim-home');
});

afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  if (stdin) Object.defineProperty(process, 'stdin', stdin);
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

test.skipIf(process.platform === 'win32')(
  'a large synced source is newer than its blob, so an incremental build sees the change',
  { timeout: 30_000 },
  async () => {
    const text = 'x'.repeat(2 * 1024 * 1024);
    await testJob({ 'yarn.lock': 'lock', 'package.json': '{}', 'large.cpp': text });
    const source = join(root, 'area', 'src', 'large.cpp');
    const sha256 = createHash('sha256').update(text).digest('hex');
    expect(readFileSync(source, 'utf8') === text).toBe(true);
    expect(lstatSync(source).mtimeMs).toBeGreaterThan(
      lstatSync(join(root, 'blobs', sha256.slice(0, 2), sha256)).mtimeMs,
    );
  },
);

const app = (patch: string | null, lock = 'lock 1') => ({
  'yarn.lock': lock,
  'package.json': JSON.stringify({ name: 'app', scripts: { postinstall: 'patch-package' } }),
  ...(patch === null ? {} : { 'patches/dep+1.0.0.patch': patch }),
});

test.skipIf(process.platform === 'win32')(
  'npm pruning a dev dependency invalidates the install even with an unchanged root lockfile',
  { timeout: 30_000 },
  async () => {
    const fixture = {
      name: 'fixture',
      version: '1.0.0',
      devDependencies: { tool: 'file:tool' },
    };
    const files = {
      '.gitignore': 'node_modules/',
      'package.json': JSON.stringify(fixture),
      'tool/package.json': JSON.stringify({ name: 'tool', version: '1.0.0' }),
      'package-lock.json': JSON.stringify({
        ...fixture,
        lockfileVersion: 3,
        packages: {
          '': fixture,
          'node_modules/tool': { resolved: 'tool', link: true },
          tool: { version: '1.0.0', dev: true },
        },
      }),
    };
    process.env.npm_config_offline = 'true';
    process.env.npm_config_cache = join(root, 'npm-cache');
    await testJob(files);
    const cwd = join(root, 'area', 'src');
    const tool = join(cwd, 'node_modules', 'tool');
    expect(existsSync(tool)).toBe(true);
    const marker = join(root, 'area', 'dependencies');
    const installed = lstatSync(marker).mtimeMs;
    await testJob(files);
    expect(lstatSync(marker).mtimeMs).toBe(installed);
    execFileSync('npm', ['prune', '--omit=dev', '--no-save'], { cwd, stdio: 'pipe' });
    expect(existsSync(tool)).toBe(false);
    await testJob(files);
    expect(existsSync(tool)).toBe(true);
  },
);

test.skipIf(process.platform === 'win32')(
  'an edited or removed patch reinstalls from an empty tree, and a lockfile change alone installs over the tree',
  { timeout: 30_000 },
  async () => {
    await testJob(app('patch 1'));
    await testJob(app('patch 1'));
    expect(installs()).toEqual([expect.stringMatching(/ fresh$/)]);
    await testJob(app('patch 2'));
    expect(installs().at(-1)).toMatch(/ fresh$/);
    await testJob(app(null));
    expect(installs().at(-1)).toMatch(/ fresh$/);
    await testJob(app(null, 'lock 2'));
    expect(installs()).toHaveLength(4);
    expect(installs().at(-1)).toMatch(/ kept$/);
  },
);

test.skipIf(process.platform === 'win32')(
  'two apps with different install scripts on one install switch without reinstalling, and an edited script reinstalls from an empty tree',
  { timeout: 30_000 },
  async () => {
    const files = (b = 'echo b') => ({
      'yarn.lock': 'lock',
      'package.json': JSON.stringify({ private: true, workspaces: ['apps/*'] }),
      'apps/a/package.json': JSON.stringify({ name: 'a', scripts: { postinstall: 'echo a' } }),
      'apps/b/package.json': JSON.stringify({ name: 'b', scripts: { postinstall: b } }),
    });
    await testJob(files(), 'apps/a');
    await testJob(files(), 'apps/b');
    await testJob(files(), 'apps/a');
    await testJob(files(), 'apps/b');
    expect(installs()).toHaveLength(1);
    await testJob(files('echo b2'), 'apps/b');
    expect(installs()).toHaveLength(2);
    expect(installs().at(-1)).toMatch(/ fresh$/);
    await testJob(files('echo b2'), 'apps/a');
    expect(installs()).toHaveLength(2);
  },
);

test.skipIf(process.platform === 'win32')(
  'an edited patch at the install root reinstalls from an empty tree for an app the worker has not built yet',
  { timeout: 30_000 },
  async () => {
    const files = (patch: string) => ({
      'yarn.lock': 'lock',
      'package.json': JSON.stringify({
        private: true,
        workspaces: ['apps/*'],
        scripts: { postinstall: 'patch-package' },
      }),
      'patches/dep+1.0.0.patch': patch,
      'apps/a/package.json': JSON.stringify({ name: 'a' }),
      'apps/b/package.json': JSON.stringify({ name: 'b' }),
    });
    await testJob(files('patch 1'), 'apps/a');
    await testJob(files('patch 2'), 'apps/b');
    expect(installs()).toHaveLength(2);
    expect(installs().at(-1)).toMatch(/ fresh$/);
  },
);

test.skipIf(process.platform === 'win32')(
  'a node_modules the worker has no install record for reinstalls from an empty tree',
  { timeout: 30_000 },
  async () => {
    mkdirSync(join(root, 'area', 'src', 'node_modules'), { recursive: true });
    await testJob(app('patch 1'));
    expect(installs()).toEqual([expect.stringMatching(/ fresh$/)]);
  },
);

test.skipIf(process.platform === 'win32')(
  'a failed clean install followed by reverting the patch reinstalls from an empty tree again',
  { timeout: 30_000 },
  async () => {
    await testJob(app('patch 1'));
    writeFileSync(join(root, 'fail'), '');
    await testJob(app('patch 2'), '.', false);
    rmSync(join(root, 'fail'));
    await testJob(app('patch 1'));
    expect(installs()).toHaveLength(3);
    expect(installs().at(-1)).toMatch(/ fresh$/);
  },
);

test.skipIf(process.platform === 'win32')(
  'an install marker another Stim version wrote since the record reinstalls from an empty tree',
  { timeout: 30_000 },
  async () => {
    await testJob(app('patch 1'));
    const marker = join(root, 'area', 'dependencies');
    writeFileSync(marker, readFileSync(marker));
    await testJob(app('patch 1'));
    expect(installs()).toHaveLength(2);
    expect(installs().at(-1)).toMatch(/ fresh$/);
  },
);

test.skipIf(process.platform === 'win32')(
  'a clean install keeps the node_modules files the checkout syncs',
  { timeout: 30_000 },
  async () => {
    const files = (patch: string) => ({
      ...app(patch),
      'fixture/package.json': JSON.stringify({ name: 'fixture' }),
      'fixture/node_modules/dep/index.js': 'module.exports = 1;\n',
      'linked/package.json': JSON.stringify({ name: 'linked' }),
    });
    const links = { 'linked/node_modules': '../fixture/node_modules' };
    await testJob(files('patch 1'), '.', true, links);
    await testJob(files('patch 2'), '.', true, links);
    expect(installs().at(-1)).toMatch(/ fresh$/);
    expect(existsSync(join(root, 'area', 'src', 'fixture', 'node_modules', 'dep', 'index.js'))).toBe(true);
    expect(lstatSync(join(root, 'area', 'src', 'linked', 'node_modules')).isSymbolicLink()).toBe(true);
  },
);

test.skipIf(process.platform === 'win32')(
  'the remote Rust runner finds nextest and sccache on the worker',
  async () => {
    const bin = join(root, 'bin');
    write(join(bin, 'sccache'), '#!/bin/sh\n[ "$1" = "--start-server" ]\n', 0o755);
    write(join(bin, 'cargo-nextest'), '#!/bin/sh\nexit 0\n', 0o755);
    write(join(bin, 'cargo'), '#!/bin/sh\nprintf "%s\\n" "$*" "$RUSTC_WRAPPER" "$SCCACHE_DIR"\n', 0o755);
    const output = await testJob(
      { 'Cargo.toml': '[workspace]\n', '.config/nextest.toml': '[profile.default]\n' },
      '.',
      true,
      {},
      'rust',
    );
    expect(output.trim().split('\n')).toEqual([
      'nextest run --test-threads 1',
      join(bin, 'sccache'),
      join(root, 'host-home', 'cache', 'sccache.noindex'),
    ]);
  },
);
