import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..', '..');
const SCRIPT = join(REPO, 'scripts', 'release-prep.mjs');
const PACKAGE_DIRS = ['stim-cli', 'cache-s3'];
const EXACT_RANGE = 'workspace:*';
const PEER_RANGE = 'workspace:^';

const manifestIn = (root, dir) => join(root, 'packages', dir, 'package.json');
const readManifest = (root, dir) => JSON.parse(readFileSync(manifestIn(root, dir), 'utf8'));
const versionsIn = (root) => PACKAGE_DIRS.map((dir) => readManifest(root, dir).version);

const runPrep = (root, ...args) =>
  spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: REPO,
    encoding: 'utf8',
    env: { ...process.env, RELEASE_PREP_ROOT: root, RELEASE_PREP_SKIP_LICENSES: '1' },
  });

const makeWorkspace = () => {
  const root = mkdtempSync(join(tmpdir(), 'stim-release-prep-'));
  for (const file of ['pnpm-workspace.yaml', 'pnpm-lock.yaml']) cpSync(join(REPO, file), join(root, file));
  cpSync(join(REPO, 'patches'), join(root, 'patches'), { recursive: true });
  for (const dir of ['website', 'apps/mobile', 'apps/demo-server', '.github/actions/stim-ci']) {
    mkdirSync(join(root, dir), { recursive: true });
    cpSync(join(REPO, dir, 'package.json'), join(root, dir, 'package.json'));
  }
  for (const dir of readdirSync(join(REPO, 'packages'))) {
    mkdirSync(join(root, 'packages', dir), { recursive: true });
    cpSync(join(REPO, 'packages', dir, 'package.json'), manifestIn(root, dir));
  }
  const rootManifest = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8'));
  delete rootManifest.scripts.preinstall;
  writeFileSync(join(root, 'package.json'), `${JSON.stringify(rootManifest, null, 2)}\n`);
  return root;
};

const withWorkspace = (body) => {
  const root = makeWorkspace();
  try {
    body(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

test('--check accepts the repository as it stands', () => {
  const result = spawnSync(process.execPath, [SCRIPT, '--check'], { cwd: REPO, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /packages at \d+\.\d+\.\d+/);
  assert.match(result.stdout, /inter-package ranges, workspace:\^ for peers, else workspace:\*/);
});

test('the published packages share one version, workspace:^ peer ranges and workspace:* other ranges', () => {
  const versions = new Set(PACKAGE_DIRS.map((dir) => readManifest(REPO, dir).version));
  assert.equal(versions.size, 1, `versions are not in lockstep: ${[...versions].join(', ')}`);

  for (const dir of PACKAGE_DIRS) {
    const pkg = readManifest(REPO, dir);
    for (const group of ['dependencies', 'devDependencies', 'peerDependencies']) {
      for (const [name, range] of Object.entries(pkg[group] ?? {})) {
        if (name !== 'stim' && !name.startsWith('@stim-cli/')) continue;
        const expected = group === 'peerDependencies' ? PEER_RANGE : EXACT_RANGE;
        assert.equal(range, expected, `packages/${dir} ${group}.${name} is "${range}"`);
      }
    }
  }
});

test('--check refuses an internal range that is not workspace:*', () => {
  withWorkspace((root) => {
    for (const range of ['^1.0.0', 'workspace:^']) {
      const core = readManifest(root, 'stim-cli');
      core.devDependencies = { ...core.devDependencies, stim: range };
      writeFileSync(manifestIn(root, 'stim-cli'), `${JSON.stringify(core, null, 2)}\n`);

      const result = runPrep(root, '--check');
      assert.equal(result.status, 1, result.stdout);
      assert.ok(result.stderr.includes(`devDependencies.stim is "${range}", not "workspace:*"`), result.stderr);
    }
  });
});

test('--check refuses a peer range that is not workspace:^', () => {
  withWorkspace((root) => {
    const s3 = readManifest(root, 'cache-s3');
    s3.peerDependencies = { ...s3.peerDependencies, stim: 'workspace:*' };
    writeFileSync(manifestIn(root, 'cache-s3'), `${JSON.stringify(s3, null, 2)}\n`);

    const result = runPrep(root, '--check');
    assert.equal(result.status, 1, result.stdout);
    assert.ok(result.stderr.includes('peerDependencies.stim is "workspace:*", not "workspace:^"'), result.stderr);
  });
});

test('a bump rewrites every published version and leaves the lockfile alone', () => {
  withWorkspace((root) => {
    const before = readManifest(root, 'stim-cli').version;
    const privateBefore = readManifest(root, 'core').version;
    const lockBefore = readFileSync(join(root, 'pnpm-lock.yaml'), 'utf8');

    const result = runPrep(root, '99.0.0');
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(
      versionsIn(root),
      Array.from({ length: PACKAGE_DIRS.length }, () => '99.0.0'),
    );
    assert.notEqual(before, '99.0.0');
    assert.equal(readManifest(root, 'core').version, privateBefore);

    const cli = readManifest(root, 'stim-cli');
    assert.equal(cli.devDependencies['@stim-cli/core'], 'workspace:*', 'the bump must not touch the ranges');
    assert.equal(
      readFileSync(join(root, 'pnpm-lock.yaml'), 'utf8'),
      lockBefore,
      'a version bump must not move the lockfile',
    );
    assert.equal(runPrep(root, '--check').status, 0, result.stderr);
  });
});

test('a malformed, non-increasing, or missing version is refused without touching a manifest', () => {
  withWorkspace((root) => {
    const before = versionsIn(root);
    for (const args of [[], ['v1.2.3'], ['1.2'], ['1.2.3.4'], ['01.2.3'], ['0.0.1'], [before[0]]]) {
      const result = runPrep(root, ...args);
      assert.equal(result.status, 1, `expected a refusal for ${JSON.stringify(args)}`);
      assert.deepEqual(versionsIn(root), before, `${JSON.stringify(args)} changed a manifest`);
    }
  });
});

test('a manifest the bump cannot rewrite leaves every version where it was', () => {
  withWorkspace((root) => {
    const before = versionsIn(root);
    writeFileSync(manifestIn(root, 'stim-cli'), '{ "name": "stim" }\n');

    const result = runPrep(root, '99.0.0');
    assert.equal(result.status, 1, result.stdout);
    const others = PACKAGE_DIRS.filter((dir) => dir !== 'stim-cli');
    assert.deepEqual(
      others.map((dir) => readManifest(root, dir).version),
      others.map((dir) => before[PACKAGE_DIRS.indexOf(dir)]),
      'the other manifests must not be left bumped',
    );
  });
});

test('pnpm pack ships the CLI without private workspace runtime dependencies', (t) => {
  const out = mkdtempSync(join(tmpdir(), 'stim-release-pack-'));
  try {
    const packed = execFileSync('pnpm', ['pack', '--pack-destination', out], {
      cwd: join(REPO, 'packages', 'stim-cli'),
      encoding: 'utf8',
    })
      .trim()
      .split('\n')
      .at(-1);
    const shipped = JSON.parse(execFileSync('tar', ['-xzOf', packed, 'package/package.json'], { encoding: 'utf8' }));
    const version = readManifest(REPO, 'stim-cli').version;

    assert.equal(shipped.name, 'stim');
    assert.equal(shipped.version, version);
    for (const group of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
      for (const name of Object.keys(shipped[group] ?? {})) {
        assert.equal(name.startsWith('@stim-cli/'), false, `${group}.${name} reached the tarball`);
      }
    }
    assert.equal(JSON.stringify(shipped).includes('workspace:'), false, 'a workspace: range reached the tarball');
    const entries = execFileSync('tar', ['-tzf', packed], { encoding: 'utf8' }).split(/\r?\n/);
    for (const name of ['stim-host.c', 'helper-service.m', 'Info.plist']) {
      assert.ok(
        entries.includes(`package/dist/stim-host/${name}`),
        `dist/stim-host/${name} is missing from the tarball`,
      );
    }
    const helper = join(REPO, 'packages', 'stim-cli', 'native', 'darwin', 'stim-fsevents');
    if (existsSync(helper)) {
      const pin = JSON.parse(
        readFileSync(join(REPO, 'packages', 'stim-cli', 'native', 'fsevents-release.json'), 'utf8'),
      );
      const binary = execFileSync('tar', ['-xzOf', packed, 'package/native/darwin/stim-fsevents']);
      assert.equal(
        createHash('sha256').update(binary).digest('hex'),
        pin.binarySha256,
        'packed helper differs from its release pin',
      );
    } else {
      t.diagnostic(
        'Source checkout has no fetched FSEvents helper; fetch the real pin before checking the native payload.',
      );
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});
