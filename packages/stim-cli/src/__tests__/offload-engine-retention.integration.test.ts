import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BuildJobOutcome, BuildStartParams } from '@stim-cli/core/protocol';
import { buildSlotPath } from '@stim-cli/core/state';
import { BuildHost } from '../job/offload/host.ts';
import { buildClaimRoot, keptEntries, readBuildClaims } from '../engine-store/claims.ts';
import { readClaimSet } from '../ownership-claim.ts';

const fixture = vi.hoisted(() => ({ root: '' }));
vi.mock('../daemon/engine-switch.ts', async (original) => ({
  ...(await original<typeof import('../daemon/engine-switch.ts')>()),
  ownStoreEngine: () => ({ root: fixture.root, build: '0123456789ab' }),
}));

test('a worker that exits without an acknowledgement retains its selected engine claim', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stim-offload-engine-'));
  fixture.root = join(root, 'engine');
  const tree = join(fixture.root, '0123456789ab');
  mkdirSync(join(tree, 'dist'), { recursive: true });
  writeFileSync(join(tree, 'dist', 'cli.mjs'), '');
  writeFileSync(join(tree, '.stim-manifest.json'), JSON.stringify({ format: 1, build: '0123456789ab' }));
  const home = join(root, 'home');
  mkdirSync(home);
  writeFileSync(join(home, 'config.json'), JSON.stringify({ server: { maxLoadPerCore: 100_000 } }));
  vi.stubEnv('STIM_HOME', home);
  const worker = join(root, 'worker.mjs');
  writeFileSync(worker, "process.stdin.resume(); process.stdin.on('end', () => process.exit(0));");
  const host = new BuildHost({ worker, env: process.env });
  const session = host.session('client', { OPEN: 1, readyState: 1, bufferedAmount: 0, send: () => {} }, () => {});
  try {
    const job = await host.launch({
      client: 'client',
      repo: 'repo',
      job: { platform: 'ios' },
      session,
      send: () => {},
    });
    if ('error' in job) throw new Error(job.error.message);
    await job.done;
    expect(job.outcome).toMatchObject({ ok: false, code: 'cleanup-unresolved' });
    const claimRoot = buildClaimRoot(fixture.root, '0123456789ab');
    expect(readClaimSet(claimRoot).live).toEqual(
      expect.arrayContaining([expect.objectContaining({ childDeclared: true })]),
    );
    expect(keptEntries({ current: null, previous: null, staged: null }, readBuildClaims(fixture.root))).toContain(
      '0123456789ab',
    );
  } finally {
    session.close();
    await host.close();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
});

function mirrorFixture(extraFiles: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'stim-offload-engine-'));
  fixture.root = join(root, 'engine');
  const tree = join(fixture.root, '0123456789ab');
  mkdirSync(join(tree, 'dist'), { recursive: true });
  writeFileSync(join(tree, 'dist', 'cli.mjs'), '');
  writeFileSync(join(tree, '.stim-manifest.json'), JSON.stringify({ format: 1, build: '0123456789ab' }));
  const home = join(root, 'home');
  mkdirSync(home);
  writeFileSync(
    join(home, 'config.json'),
    JSON.stringify({ server: { maxLoadPerCore: 100_000 }, concurrency: { maxBuilds: 1 } }),
  );
  vi.stubEnv('STIM_HOME', home);
  let gitEnv: NodeJS.ProcessEnv = {};
  const host = new BuildHost({
    worker: fileURLToPath(new URL('../../dist/cli.mjs', import.meta.url)),
    workerArgs: ['__job', 'offload-worker'],
    env: process.env,
    currentEnv: () => ({ ...process.env, GIT_CONFIG_COUNT: '0', ...gitEnv }),
    limits: { minFreeBytes: 0 },
  });
  let finish: (value: BuildJobOutcome) => void;
  const session = host.session('client', { OPEN: 1, readyState: 1, bufferedAmount: 0, send: () => {} }, (event) => {
    if ('outcome' in event && event.outcome) finish(event.outcome);
  });
  onTestFinished(async () => {
    session.close();
    try {
      await host.close();
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });
  const area = join(host.clientDir('client'), 'repos', 'repo');
  const src = join(area, 'src');
  const gitDir = join(src, '.git');
  const claimRoots = [`${area}.claims`, buildSlotPath(0), buildClaimRoot(fixture.root, '0123456789ab')];
  const claimsReleased = () => {
    for (const path of claimRoots) expect(readClaimSet(path)).toMatchObject({ live: [], unresolved: [] });
  };
  const source = '// build mirror fixture\n';
  const files = Object.entries({ 'Package.swift': source, ...extraFiles }).map(([path, text]) => {
    const data = Buffer.from(text);
    return {
      path,
      kind: 'file' as const,
      size: data.length,
      sha256: createHash('sha256').update(data).digest('hex'),
      data,
    };
  });
  expect(
    session.sync({
      repo: 'repo',
      files: files.map(({ data: _data, ...file }) => file),
      done: true,
    }),
  ).toMatchObject({ result: { missing: files.map(({ sha256 }) => sha256) } });
  for (const { data, sha256 } of files)
    expect(session.blob(Buffer.concat([Buffer.from(sha256, 'hex'), data]))).toBeNull();
  const start = async (nextEnv: NodeJS.ProcessEnv = {}, options: Partial<BuildStartParams> = {}) => {
    gitEnv = nextEnv;
    const outcome = new Promise<BuildJobOutcome>((resolve) => {
      finish = resolve;
    });
    const started = await session.start({
      repo: 'repo',
      project: '',
      platform: 'macos',
      stimBuild: 'fixture',
      compat: 6,
      fingerprint: 'a'.repeat(64),
      macos: { product: 'Fixture', infoPlist: 'Info.plist', bundleId: 'dev.stim.fixture' },
      ...options,
    });
    if ('error' in started) throw new Error(started.error.message);
    return outcome;
  };
  return { root, area, src, gitDir, claimRoots, claimsReleased, start, source: Buffer.from(source) };
}

describe.skipIf(process.platform === 'win32')('offloaded mirror setup', () => {
  test('a partial Git init releases all build claims and can be retried in the same mirror', async () => {
    const { src, gitDir, claimsReleased, start, source } = mirrorFixture();
    mkdirSync(gitDir, { recursive: true });
    const lock = join(gitDir, 'config.lock');
    writeFileSync(lock, '');
    const mirrorInode = statSync(gitDir).ino;
    try {
      expect(await start()).toMatchObject({
        ok: false,
        code: 'mirror-prepare',
        message: expect.stringContaining('could not lock config file'),
      });
      expect(existsSync(join(gitDir, 'HEAD'))).toBe(false);
      expect(existsSync(join(src, 'Package.swift'))).toBe(false);
      claimsReleased();
    } finally {
      rmSync(lock);
    }

    expect(await start()).toMatchObject({ ok: false, code: 'fingerprint-mismatch' });
    expect(existsSync(join(gitDir, 'HEAD'))).toBe(true);
    expect(statSync(gitDir).ino).toBe(mirrorInode);
    expect(readFileSync(join(src, 'Package.swift'))).toEqual(source);
    claimsReleased();
  });

  test.each(['index.lock', 'refs/heads/main.lock'])(
    'a held %s reports the cause and admits the next build',
    async (name) => {
      const { src, gitDir, claimsReleased, start, source } = mirrorFixture();
      execFileSync('git', ['init', '--quiet', '--initial-branch=main', src]);
      const hook = join(gitDir, 'hooks', 'post-index-change');
      const hookMarker = join(src, '..', 'post-index-change-ran');
      writeFileSync(hook, '#!/bin/sh\nprintf ran > ../post-index-change-ran\n', { mode: 0o755 });
      const lock = join(gitDir, name);
      writeFileSync(lock, '');
      try {
        expect(await start()).toMatchObject({
          ok: false,
          code: 'mirror-prepare',
          message: expect.stringContaining(name),
        });
        expect(existsSync(join(src, 'Package.swift'))).toBe(false);
        claimsReleased();
      } finally {
        rmSync(lock);
      }
      expect(await start()).toMatchObject({ ok: false, code: 'fingerprint-mismatch' });
      expect(readFileSync(join(src, 'Package.swift'))).toEqual(source);
      expect(existsSync(hookMarker)).toBe(false);
      claimsReleased();
    },
  );

  test('a failed mirror record write releases build claims and admits a retry', async () => {
    const { root, area, src, claimsReleased, start, source } = mirrorFixture();
    const workerHome = join(area, 'home');
    mkdirSync(workerHome, { recursive: true });
    const ledger = join(workerHome, 'created-devices.json');
    writeFileSync(ledger, JSON.stringify({ version: 1, ios: ['LEFT-BY-A-STOPPED-BUILD'], android: [], web: [] }));
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'xcrun'),
      [
        '#!/bin/sh',
        '[ "$*" = "simctl list devices --json" ] || exit 1',
        '[ ! -e src/Package.swift ] || exit 1',
        `printf '%s\\n' '{"devices":{}}'`,
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    const env = { PATH: `${bin}${delimiter}${process.env.PATH ?? ''}` };
    const record = join(area, 'mirror.json');
    mkdirSync(record, { recursive: true });
    try {
      expect(await start(env)).toMatchObject({
        ok: false,
        code: 'mirror-prepare',
        message: expect.stringContaining('mirror.json'),
      });
      expect(readFileSync(join(src, 'Package.swift'))).toEqual(source);
      expect(JSON.parse(readFileSync(ledger, 'utf8'))).toMatchObject({ ios: [] });
      expect(readdirSync(area).filter((name) => name.startsWith('mirror.json.'))).toEqual([]);
      claimsReleased();
    } finally {
      rmSync(record, { recursive: true });
    }
    expect(await start(env)).toMatchObject({ ok: false, code: 'fingerprint-mismatch' });
    expect(statSync(record).isFile()).toBe(true);
    claimsReleased();
  });

  test('a native Git index filter failure retains the build claims', async () => {
    const { area, src, claimRoots, start } = mirrorFixture({ '.gitattributes': 'Package.swift filter=lfs\n' });
    execFileSync('git', ['init', '--quiet', src]);
    execFileSync('git', ['-C', src, 'config', '--local', 'filter.lfs.clean', 'printf invoked > ../filter-ran; exit 1']);
    execFileSync('git', ['-C', src, 'config', '--local', 'filter.lfs.required', 'true']);
    const outcome = await start(
      {},
      {
        platform: 'ios',
        runtime: 'iOS-27-0',
        native: { provider: 'xcode', sourceDigest: 'b'.repeat(64), cacheKey: 'fixture', arch: null, parameters: {} },
        optimizations: { compilationCache: false, prefixMapping: false, swiftCompilationCache: null },
      },
    );
    expect(readFileSync(join(area, 'filter-ran'), 'utf8')).toBe('invoked');
    expect(outcome).toMatchObject({ ok: false, code: 'cleanup-unresolved' });
    for (const path of claimRoots)
      expect(readClaimSet(path).live).toEqual([expect.objectContaining({ childDeclared: true })]);
  });

  test('the worker respects Git ownership checks before changing an existing mirror', async () => {
    const { src, gitDir, claimsReleased, start } = mirrorFixture();
    execFileSync('git', ['init', '--quiet', src]);
    writeFileSync(join(src, 'staged'), 'work in progress');
    execFileSync('git', ['-C', src, 'add', 'staged']);
    const index = join(gitDir, 'index');
    const staged = readFileSync(index);

    expect(await start({ GIT_TEST_ASSUME_DIFFERENT_OWNER: 'true' })).toMatchObject({
      ok: false,
      code: 'mirror-prepare',
      message: expect.stringContaining('dubious ownership'),
    });
    expect(readFileSync(index)).toEqual(staged);
    expect(existsSync(join(src, 'Package.swift'))).toBe(false);
    claimsReleased();
  });

  test('the worker mirror does not use another repository named by inherited Git settings', async () => {
    const { root, src, gitDir, claimsReleased, start, source } = mirrorFixture();
    const outside = join(root, 'unrelated');
    const outsideGit = join(outside, '.git');
    const git = (...args: string[]) => execFileSync('git', ['-C', outside, ...args], { encoding: 'utf8' });
    execFileSync('git', ['init', '--quiet', outside]);
    git(
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@stim.invalid',
      'commit',
      '--quiet',
      '--allow-empty',
      '--no-gpg-sign',
      '-m',
      'Unrelated repo',
    );
    writeFileSync(join(outside, 'staged'), 'work in progress');
    git('add', 'staged');
    const head = git('rev-parse', 'HEAD');
    const index = join(outsideGit, 'index');
    const objects = join(outsideGit, 'objects');
    const outsideIndex = readFileSync(index);
    const outsideObjects = readdirSync(objects, { recursive: true }).toSorted();
    const templates = join(root, 'git-template');
    mkdirSync(templates);
    writeFileSync(join(templates, 'commondir'), `${outsideGit}\n`);

    const outcome = await start({
      GIT_DIR: outsideGit,
      GIT_WORK_TREE: outside,
      GIT_COMMON_DIR: outsideGit,
      GIT_INDEX_FILE: index,
      GIT_OBJECT_DIRECTORY: objects,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: objects,
      GIT_TEMPLATE_DIR: templates,
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'init.defaultBranch',
      GIT_CONFIG_VALUE_0: 'bad?branch',
    });

    expect(outcome).toMatchObject({ ok: false, code: 'fingerprint-mismatch' });
    expect(existsSync(join(gitDir, 'commondir'))).toBe(false);
    writeFileSync(join(gitDir, 'commondir'), `${outsideGit}\n`);
    expect(await start()).toMatchObject({
      ok: false,
      code: 'mirror-prepare',
      message: expect.stringContaining('commondir'),
    });
    expect(git('rev-parse', 'HEAD')).toBe(head);
    expect(readFileSync(index)).toEqual(outsideIndex);
    expect(readdirSync(objects, { recursive: true }).toSorted()).toEqual(outsideObjects);
    expect(readFileSync(join(src, 'Package.swift'))).toEqual(source);
    claimsReleased();
  });
});
