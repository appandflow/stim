import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BuildJobOutcome } from '@stim-cli/core/protocol';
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

test.skipIf(process.platform === 'win32')(
  'a partial Git init releases all build claims and can be retried in the same mirror',
  { timeout: 30_000 },
  async () => {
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
    let invalidBranch = true;
    const host = new BuildHost({
      worker: fileURLToPath(new URL('../../dist/cli.mjs', import.meta.url)),
      workerArgs: ['__job', 'offload-worker'],
      env: process.env,
      currentEnv: () => ({
        ...process.env,
        GIT_CONFIG_COUNT: invalidBranch ? '1' : '0',
        GIT_CONFIG_KEY_0: 'init.defaultBranch',
        GIT_CONFIG_VALUE_0: 'bad?branch',
      }),
      limits: { minFreeBytes: 0 },
    });
    let finish: (value: BuildJobOutcome) => void;
    const session = host.session('client', { OPEN: 1, readyState: 1, bufferedAmount: 0, send: () => {} }, (event) => {
      if ('outcome' in event && event.outcome) finish(event.outcome);
    });
    const area = join(host.clientDir('client'), 'repos', 'repo');
    const src = join(area, 'src');
    const gitDir = join(src, '.git');
    const claimRoots = [`${area}.claims`, buildSlotPath(0), buildClaimRoot(fixture.root, '0123456789ab')];
    const claimsReleased = () => {
      for (const path of claimRoots) expect(readClaimSet(path)).toMatchObject({ live: [], unresolved: [] });
    };
    const start = async () => {
      const outcome = new Promise<BuildJobOutcome>((resolve) => {
        finish = resolve;
      });
      const params = {
        repo: 'repo',
        project: '',
        platform: 'macos',
        stimBuild: 'fixture',
        compat: 6,
        fingerprint: 'a'.repeat(64),
        macos: { product: 'Fixture', infoPlist: 'Info.plist', bundleId: 'dev.stim.fixture' },
      };
      const started = await session.start(params);
      if ('error' in started) throw new Error(started.error.message);
      return outcome;
    };
    try {
      const source = Buffer.from('// build mirror fixture\n');
      const hash = createHash('sha256').update(source).digest('hex');
      expect(
        session.sync({
          repo: 'repo',
          files: [{ path: 'Package.swift', kind: 'file', size: source.length, sha256: hash }],
          done: true,
        }),
      ).toMatchObject({ result: { missing: [hash] } });
      expect(session.blob(Buffer.concat([Buffer.from(hash, 'hex'), source]))).toBeNull();

      const failed = await start();
      expect(existsSync(join(gitDir, 'config'))).toBe(true);
      expect(existsSync(join(gitDir, 'HEAD'))).toBe(false);
      expect(existsSync(join(src, 'Package.swift'))).toBe(false);
      expect(failed).toMatchObject({
        ok: false,
        code: 'mirror-prepare',
        message: expect.stringContaining('bad?branch'),
      });
      claimsReleased();
      const mirrorInode = statSync(gitDir).ino;

      invalidBranch = false;
      expect(await start()).toMatchObject({ ok: false, code: 'fingerprint-mismatch' });
      expect(existsSync(join(gitDir, 'HEAD'))).toBe(true);
      expect(statSync(gitDir).ino).toBe(mirrorInode);
      expect(readFileSync(join(src, 'Package.swift'))).toEqual(source);
      claimsReleased();
    } finally {
      session.close();
      await host.close();
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  },
);
