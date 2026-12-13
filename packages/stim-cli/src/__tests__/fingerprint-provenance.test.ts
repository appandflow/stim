import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { packageRoot } from '../fingerprint/closure.ts';
import { IndexSession, traceReads } from '../fingerprint/index-store.ts';
import { patches, staticInputs } from '../fingerprint/inputs.ts';
import { preimage, preimageHash } from '../fingerprint/key.ts';
import { lockfileClassifier, parseJsonc } from '../fingerprint/provenance.ts';

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function install(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'stim-fp-prov-'));
  temps.push(root);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const npmLock = JSON.stringify({
  lockfileVersion: 3,
  packages: {
    '': { name: 'app' },
    'node_modules/reg': {
      version: '1.0.0',
      resolved: 'https://registry.npmjs.org/reg/-/reg-1.0.0.tgz',
      integrity: 'sha512-reg',
    },
    'node_modules/linked': { resolved: '../linked', link: true },
    'node_modules/from-git': { version: '1.0.0', resolved: 'git+ssh://git@github.com/a/b.git#abc' },
    'node_modules/bare-tarball': { version: '1.0.0', resolved: 'https://example.com/b.tgz' },
  },
});

const pnpmLock = `lockfileVersion: '9.0'

importers:

  .:
    dependencies: {}

packages:

  reg@1.0.0:
    resolution: {integrity: sha512-reg}

  patched@2.0.0:
    resolution: {integrity: sha512-patched}

  '@scope/tar@1.0.0':
    resolution: {tarball: https://example.com/tar.tgz}

  forked@https://codeload.github.com/a/forked/tar.gz/abc:
    resolution: {tarball: https://codeload.github.com/a/forked/tar.gz/abc}
    version: 1.0.0

  forked@1.0.0:
    resolution: {integrity: sha512-forked}

snapshots:

  reg@1.0.0: {}

  patched@2.0.0(patch_hash=aaaa)(reg@1.0.0(patch_hash=bbbb)): {}
`;

const yarnClassicLock = `# yarn lockfile v1


reg@^1.0.0:
  version "1.0.0"
  resolved "https://registry.yarnpkg.com/reg/-/reg-1.0.0.tgz#abc"
  integrity sha512-reg

"local@file:../local":
  version "1.0.0"

"gitdep@git+https://github.com/a/gitdep.git":
  version "1.0.0"
  resolved "git+https://github.com/a/gitdep.git#abc"
`;

const yarnBerryLock = `__metadata:
  version: 8

"reg@npm:^1.0.0":
  version: 1.0.0
  resolution: "reg@npm:1.0.0"
  checksum: 10c0/reg

"pat@npm:2.0.0":
  version: 2.0.0
  resolution: "pat@npm:2.0.0"
  checksum: 10c0/pat

"pat@patch:pat@npm%3A2.0.0#~/.yarn/patches/pat.patch":
  version: 2.0.0
  resolution: "pat@patch:pat@npm%3A2.0.0#~/.yarn/patches/pat.patch::version=2.0.0&hash=cafe"
  checksum: 10c0/patched

"ws@workspace:packages/ws":
  version: 0.0.0
  resolution: "ws@workspace:packages/ws"
`;

const bunLock = `{
  // Bun text lockfile with JSONC comment and comma-bracket filename
  "lockfileVersion": 1,
  "patchedDependencies": {
    "pat@1.0.0": "vendor-patches/pat@1.0.0.patch",
    "comma@1.0.0": "vendor-patches/comma,].patch",
  },
  "packages": {
    "reg": ["reg@1.0.0", "", {}, "sha512-reg"],
    "@scope/pkg": ["@scope/pkg@1.2.3", "", {}, "sha512-scoped"],
    "pat": ["pat@1.0.0", "", {}, "sha512-pat"],
    "comma": ["comma@1.0.0", "", {}, "sha512-comma"],
    "malformed": ["malformed@1.0.0", "sha512-fake"],
    "gh": ["gh@github:a/gh#abc", {}, "a-gh-abc"],
    "parent/reg": ["reg@2.0.0", "", {}, "sha512-reg2"],
    "conflict-a": ["dup@1.0.0", "", {}, "sha512-one"],
    "conflict-b": ["dup@1.0.0", "", {}, "sha512-two"],
  },
}
`;

describe('package provenance from the lockfile', () => {
  test.each<[string, Record<string, string>, string, string, string, object]>([
    [
      'npm registry entry',
      { 'package-lock.json': npmLock },
      'node_modules/reg',
      'reg',
      '1.0.0',
      {
        mode: 'identity',
        integrity: 'sha512-reg',
        resolved: 'https://registry.npmjs.org/reg/-/reg-1.0.0.tgz',
      },
    ],
    [
      'npm workspace link',
      { 'package-lock.json': npmLock },
      'node_modules/linked',
      'linked',
      '1.0.0',
      { mode: 'content' },
    ],
    [
      'npm git dependency',
      { 'package-lock.json': npmLock },
      'node_modules/from-git',
      'from-git',
      '1.0.0',
      { mode: 'content' },
    ],
    [
      'npm tarball without integrity',
      { 'package-lock.json': npmLock },
      'node_modules/bare-tarball',
      'b',
      '1.0.0',
      { mode: 'content' },
    ],
    [
      'npm entry missing',
      { 'package-lock.json': npmLock },
      'node_modules/other',
      'other',
      '1.0.0',
      { mode: 'content' },
    ],
    [
      'npm lockfile v1, which has no install paths',
      { 'package-lock.json': JSON.stringify({ lockfileVersion: 1, dependencies: {} }) },
      'node_modules/reg',
      'reg',
      '1.0.0',
      { mode: 'content' },
    ],
    [
      'pnpm registry entry in its store directory',
      { 'pnpm-lock.yaml': pnpmLock },
      'node_modules/.pnpm/reg@1.0.0/node_modules/reg',
      'reg',
      '1.0.0',
      { mode: 'identity', integrity: 'sha512-reg' },
    ],
    [
      'pnpm patched copy, with its own patch hash and not a dependency patch',
      { 'pnpm-lock.yaml': pnpmLock },
      'node_modules/.pnpm/patched@2.0.0_patch_hash=aaaa_reg@1.0.0/node_modules/patched',
      'patched',
      '2.0.0',
      { mode: 'identity', integrity: 'sha512-patched', patch: 'aaaa' },
    ],
    [
      'pnpm tarball resolution',
      { 'pnpm-lock.yaml': pnpmLock },
      'node_modules/.pnpm/@scope+tar@1.0.0/node_modules/@scope/tar',
      '@scope/tar',
      '1.0.0',
      { mode: 'content' },
    ],
    [
      'pnpm git copy whose version a registry entry shares',
      { 'pnpm-lock.yaml': pnpmLock },
      'node_modules/.pnpm/forked@https+++codeload.github.com+a+forked+tar.gz+abc/node_modules/forked',
      'forked',
      '1.0.0',
      { mode: 'content' },
    ],
    [
      'pnpm hoisted copy of a name that also has a git origin',
      { 'pnpm-lock.yaml': pnpmLock },
      'node_modules/forked',
      'forked',
      '1.0.0',
      { mode: 'content' },
    ],
    [
      'pnpm store directory of another version',
      { 'pnpm-lock.yaml': pnpmLock },
      'node_modules/.pnpm/reg@1.0.0-beta/node_modules/reg',
      'reg',
      '1.0.0',
      { mode: 'content' },
    ],
    [
      'yarn classic registry entry',
      { 'yarn.lock': yarnClassicLock },
      'node_modules/reg',
      'reg',
      '1.0.0',
      {
        mode: 'identity',
        integrity: 'sha512-reg',
        resolved: 'https://registry.yarnpkg.com/reg/-/reg-1.0.0.tgz#abc',
      },
    ],
    [
      'yarn classic file: dependency',
      { 'yarn.lock': yarnClassicLock },
      'node_modules/local',
      'local',
      '1.0.0',
      { mode: 'content' },
    ],
    [
      'yarn classic git dependency',
      { 'yarn.lock': yarnClassicLock },
      'node_modules/gitdep',
      'gitdep',
      '1.0.0',
      { mode: 'content' },
    ],
    [
      'yarn berry registry entry',
      { 'yarn.lock': yarnBerryLock },
      'node_modules/reg',
      'reg',
      '1.0.0',
      { mode: 'identity', integrity: '10c0/reg' },
    ],
    [
      'yarn berry patch over a registry entry',
      { 'yarn.lock': yarnBerryLock },
      'node_modules/pat',
      'pat',
      '2.0.0',
      { mode: 'identity', integrity: '10c0/pat', patch: 'cafe' },
    ],
    ['yarn berry workspace', { 'yarn.lock': yarnBerryLock }, 'node_modules/ws', 'ws', '0.0.0', { mode: 'content' }],
    [
      'bun registry tuple',
      { 'bun.lock': bunLock },
      'node_modules/reg',
      'reg',
      '1.0.0',
      { mode: 'identity', integrity: 'sha512-reg' },
    ],
    [
      'bun nested registry tuple',
      { 'bun.lock': bunLock },
      'node_modules/parent/node_modules/reg',
      'reg',
      '2.0.0',
      { mode: 'identity', integrity: 'sha512-reg2' },
    ],
    [
      'bun isolated store registry tuple with peer hash',
      { 'bun.lock': bunLock },
      'node_modules/.bun/reg@1.0.0+0a57719f75d98280/node_modules/reg',
      'reg',
      '1.0.0',
      { mode: 'identity', integrity: 'sha512-reg' },
    ],
    [
      'bun isolated store scoped registry tuple without peer hash',
      { 'bun.lock': bunLock },
      'node_modules/.bun/@scope+pkg@1.2.3/node_modules/@scope/pkg',
      '@scope/pkg',
      '1.2.3',
      { mode: 'identity', integrity: 'sha512-scoped' },
    ],
    [
      'bun isolated store nested version tuple',
      { 'bun.lock': bunLock },
      'node_modules/.bun/reg@2.0.0+abcd1234/node_modules/reg',
      'reg',
      '2.0.0',
      { mode: 'identity', integrity: 'sha512-reg2' },
    ],
    [
      'bun foreign .bun store outside install root falls back to content',
      { 'bun.lock': bunLock },
      '../other/node_modules/.bun/reg@1.0.0+0a57719f75d98280/node_modules/reg',
      'reg',
      '1.0.0',
      { mode: 'content' },
    ],
    [
      'bun unlinked globalStore entry outside install root falls back to content',
      { 'bun.lock': bunLock },
      '../.bun/install/cache/links/reg@1.0.0+0a57719f75d98280-30f1804eac11bd72/node_modules/reg',
      'reg',
      '1.0.0',
      { mode: 'content' },
    ],
    [
      'bun patched registry tuple in isolated store with applied .bun-tag marker',
      {
        'bun.lock': bunLock,
        'node_modules/.bun/pat@1.0.0+0bc0586f1d1d4f95/node_modules/pat/.bun-tag-80be430fd29c871b': '',
      },
      'node_modules/.bun/pat@1.0.0+0bc0586f1d1d4f95/node_modules/pat',
      'pat',
      '1.0.0',
      { mode: 'identity', integrity: 'sha512-pat', patch: 'vendor-patches/pat@1.0.0.patch#.bun-tag-80be430fd29c871b' },
    ],
    [
      'bun patched registry tuple with comma-bracket path in JSONC bun.lock',
      {
        'bun.lock': bunLock,
        'node_modules/.bun/comma@1.0.0/node_modules/comma/.bun-tag-1122334455667788': '',
      },
      'node_modules/.bun/comma@1.0.0/node_modules/comma',
      'comma',
      '1.0.0',
      { mode: 'identity', integrity: 'sha512-comma', patch: 'vendor-patches/comma,].patch#.bun-tag-1122334455667788' },
    ],
    [
      'bun patched registry tuple without applied .bun-tag marker falls back to content',
      { 'bun.lock': bunLock },
      'node_modules/.bun/pat@1.0.0+0bc0586f1d1d4f95/node_modules/pat',
      'pat',
      '1.0.0',
      { mode: 'content' },
    ],
    [
      'bun patched registry tuple with multiple .bun-tag markers falls back to content',
      {
        'bun.lock': bunLock,
        'node_modules/.bun/pat@1.0.0+0bc0586f1d1d4f95/node_modules/pat/.bun-tag-1111111111111111': '',
        'node_modules/.bun/pat@1.0.0+0bc0586f1d1d4f95/node_modules/pat/.bun-tag-2222222222222222': '',
      },
      'node_modules/.bun/pat@1.0.0+0bc0586f1d1d4f95/node_modules/pat',
      'pat',
      '1.0.0',
      { mode: 'content' },
    ],
    [
      'bun unpatched registry tuple with unexpected .bun-tag marker falls back to content',
      {
        'bun.lock': bunLock,
        'node_modules/.bun/reg@1.0.0/node_modules/reg/.bun-tag-80be430fd29c871b': '',
      },
      'node_modules/.bun/reg@1.0.0/node_modules/reg',
      'reg',
      '1.0.0',
      { mode: 'content' },
    ],
    [
      'bun malformed 2-element tuple falls back to content',
      { 'bun.lock': bunLock },
      'node_modules/malformed',
      'malformed',
      '1.0.0',
      { mode: 'content' },
    ],
    [
      'bun isolated store directory of another version',
      { 'bun.lock': bunLock },
      'node_modules/.bun/reg@1.0.0-beta/node_modules/reg',
      'reg',
      '1.0.0',
      { mode: 'content' },
    ],
    [
      'bun isolated store tuple with conflicting integrities',
      { 'bun.lock': bunLock },
      'node_modules/.bun/dup@1.0.0+abcd1234/node_modules/dup',
      'dup',
      '1.0.0',
      { mode: 'content' },
    ],
    [
      'yarn link of a registry name and version',
      { 'yarn.lock': yarnClassicLock },
      'packages/reg',
      'reg',
      '1.0.0',
      { mode: 'content' },
    ],
    ['bun github tuple', { 'bun.lock': bunLock }, 'node_modules/gh', 'gh', '1.0.0', { mode: 'content' }],
    [
      'binary bun.lockb',
      { 'bun.lockb': '\u0000\u0001binary' },
      'node_modules/reg',
      'reg',
      '1.0.0',
      { mode: 'content' },
    ],
    ['no lockfile', {}, 'node_modules/reg', 'reg', '1.0.0', { mode: 'content' }],
    [
      "npm's install state when the lockfile is unreadable",
      { 'bun.lockb': '\u0000', 'node_modules/.package-lock.json': npmLock },
      'node_modules/reg',
      'reg',
      '1.0.0',
      { mode: 'identity', integrity: 'sha512-reg', resolved: 'https://registry.npmjs.org/reg/-/reg-1.0.0.tgz' },
    ],
  ])('%s', (_case, files, dir, name, version, expected) => {
    const root = install(files);
    const provenance = lockfileClassifier(root).classify(join(root, dir), { name, version });
    expect(provenance).toEqual(expected);
  });

  test('bun globalStore links anchored under node_modules/.bun include store hash and distinguish resolutions', () => {
    const base = mkdtempSync(join(tmpdir(), 'stim-fp-bun-global-'));
    temps.push(base);
    const root = join(base, 'repo');
    const storeA = join(base, '.bun/install/cache/links/reg@1.0.0+0a57719f75d98280-30f1804eac11bd72');
    const storeB = join(base, '.bun/install/cache/links/reg@1.0.0+0a57719f75d98280-ffffffffffffffff');
    const scopedStore = join(base, '.bun/install/cache/links/@scope+pkg@1.2.3-0dfdd7e27f28bf16');
    mkdirSync(join(root, 'node_modules/.bun'), { recursive: true });
    mkdirSync(join(storeA, 'node_modules/reg'), { recursive: true });
    mkdirSync(join(storeB, 'node_modules/reg'), { recursive: true });
    mkdirSync(join(scopedStore, 'node_modules/@scope/pkg'), { recursive: true });
    writeFileSync(join(root, 'bun.lock'), bunLock);
    symlinkSync(storeA, join(root, 'node_modules/.bun/reg@1.0.0+0a57719f75d98280'), 'dir');
    symlinkSync(scopedStore, join(root, 'node_modules/.bun/@scope+pkg@1.2.3'), 'dir');

    const classifier = lockfileClassifier(root);
    expect(classifier.classify(join(storeA, 'node_modules/reg'), { name: 'reg', version: '1.0.0' })).toEqual({
      mode: 'identity',
      integrity: 'sha512-reg',
      resolved: 'bun-store:30f1804eac11bd72',
    });
    expect(
      classifier.classify(join(scopedStore, 'node_modules/@scope/pkg'), { name: '@scope/pkg', version: '1.2.3' }),
    ).toEqual({
      mode: 'identity',
      integrity: 'sha512-scoped',
      resolved: 'bun-store:0dfdd7e27f28bf16',
    });
    // Another globalStore entry not linked by this install's node_modules/.bun falls back to content.
    expect(classifier.classify(join(storeB, 'node_modules/reg'), { name: 'reg', version: '1.0.0' })).toEqual({
      mode: 'content',
    });
    // Retargeting the local .bun link to storeB changes the provenance resolved hash.
    rmSync(join(root, 'node_modules/.bun/reg@1.0.0+0a57719f75d98280'));
    symlinkSync(storeB, join(root, 'node_modules/.bun/reg@1.0.0+0a57719f75d98280'), 'dir');
    expect(classifier.classify(join(storeB, 'node_modules/reg'), { name: 'reg', version: '1.0.0' })).toEqual({
      mode: 'identity',
      integrity: 'sha512-reg',
      resolved: 'bun-store:ffffffffffffffff',
    });
  });

  test('patches() reads Bun patchedDependencies in a monorepo and changes hash when patch bytes or .bun-tag change', () => {
    const root = install({
      'bun.lock': bunLock,
      'package.json': JSON.stringify({
        name: 'root',
        patchedDependencies: { 'extra@2.0.0': 'custom-patches/extra@2.0.0.patch', empty: '' },
      }),
      'apps/mobile/package.json': JSON.stringify({ name: 'mobile' }),
      'vendor-patches/pat@1.0.0.patch': '--- a/index.js\n+++ b/index.js\n+// v1\n',
      'vendor-patches/comma,].patch': '--- a/index.js\n+++ b/index.js\n+// comma\n',
      'custom-patches/extra@2.0.0.patch': '--- a/index.js\n+++ b/index.js\n+// extra\n',
      'node_modules/.bun/pat@1.0.0/node_modules/pat/.bun-tag-1111111111111111': '',
    });
    const appDir = join(root, 'apps/mobile');
    const before = patches({ project: appDir, install: root });
    expect('uncertain' in before).toBe(false);
    if ('uncertain' in before) return;
    expect(before.files).toEqual(
      expect.arrayContaining([
        join(root, 'vendor-patches/pat@1.0.0.patch'),
        join(root, 'vendor-patches/comma,].patch'),
        join(root, 'custom-patches/extra@2.0.0.patch'),
      ]),
    );
    expect(before.files).not.toContain(root);
    expect(before.row?.name).toBe('patched-dependencies');

    const staticFor = () => {
      const inputs = staticInputs(
        { root: appDir, tracked: new Set(), expoResolves: false },
        { platform: 'ios', iosProjectPath: 'ios' },
      );
      if ('uncertain' in inputs) throw new Error(inputs.uncertain);
      return preimageHash(
        preimage('ios', inputs.native, { projectPath: 'ios', gradleRoot: null, module: null }, inputs.inputs),
      );
    };
    const fpBefore = staticFor();

    // Editing the patch file before bun install changes the fingerprint while provenance keeps the old .bun-tag.
    const patDir = join(root, 'node_modules/.bun/pat@1.0.0/node_modules/pat');
    const provBeforeInstall = lockfileClassifier(root).classify(patDir, { name: 'pat', version: '1.0.0' });
    writeFileSync(join(root, 'vendor-patches/pat@1.0.0.patch'), '--- a/index.js\n+++ b/index.js\n+// v2\n');
    expect(staticFor()).not.toBe(fpBefore);
    expect(lockfileClassifier(root).classify(patDir, { name: 'pat', version: '1.0.0' })).toEqual(provBeforeInstall);

    // After bun install updates the .bun-tag marker, provenance changes too, preventing a pre/post-install collision.
    rmSync(join(patDir, '.bun-tag-1111111111111111'));
    writeFileSync(join(patDir, '.bun-tag-2222222222222222'), '');
    const provAfterInstall = lockfileClassifier(root).classify(patDir, { name: 'pat', version: '1.0.0' });
    expect(provAfterInstall).not.toEqual(provBeforeInstall);
    expect(provAfterInstall).toEqual({
      mode: 'identity',
      integrity: 'sha512-pat',
      patch: 'vendor-patches/pat@1.0.0.patch#.bun-tag-2222222222222222',
    });
  });

  test('parseJsonc separates comment-split tokens and ends line comments on bare CR', () => {
    expect(() => parseJsonc('{"a":1/* comment */2}')).toThrow(SyntaxError);
    expect(parseJsonc('// comment\r{"a":1,}')).toEqual({ a: 1 });
  });

  test('IndexSession invalidates cached Bun patch provenance when .bun-tag changes with byte-identical package.json', () => {
    const base = mkdtempSync(join(tmpdir(), 'stim-fp-bun-idx-patch-'));
    temps.push(base);
    const home = join(base, 'home');
    const idxDir = join(base, 'index');
    const rootA = join(base, 'wt-a');
    const rootB = join(base, 'wt-b');
    const patManifest = JSON.stringify({ name: 'pat', version: '1.0.0' });
    const seedWorktree = (root: string, tag: string) => {
      const patDir = join(root, 'node_modules/.bun/pat@1.0.0/node_modules/pat');
      mkdirSync(patDir, { recursive: true });
      mkdirSync(join(root, 'vendor-patches'), { recursive: true });
      writeFileSync(join(root, 'bun.lock'), bunLock);
      writeFileSync(join(root, 'vendor-patches/pat@1.0.0.patch'), '--- a/index.js\n+++ b/index.js\n+// v2\n');
      writeFileSync(join(root, 'vendor-patches/comma,].patch'), '--- a/index.js\n+++ b/index.js\n+// c\n');
      writeFileSync(join(patDir, 'package.json'), patManifest);
      writeFileSync(join(patDir, tag), '');
      return patDir;
    };

    const patDirA = seedWorktree(rootA, '.bun-tag-1111111111111111');
    const patDirB = seedWorktree(rootB, '.bun-tag-1111111111111111');
    const key = { evaluator: 'test', runtime: 'node' };
    const futureSince = () => BigInt(Date.now() + 10_000) * 1_000_000n;

    // Session 1 (pre-install): caches provenance with .bun-tag-1111111111111111.
    const s1 = new IndexSession(idxDir, { project: rootA, install: rootA }, key, futureSince(), true, home);
    const e1 = s1.pkg(patDirA);
    e1.name = 'pat';
    e1.version = '1.0.0';
    e1.provenance = lockfileClassifier(rootA).classify(patDirA, { name: 'pat', version: '1.0.0' });
    expect(e1.provenance).toEqual({
      mode: 'identity',
      integrity: 'sha512-pat',
      patch: 'vendor-patches/pat@1.0.0.patch#.bun-tag-1111111111111111',
    });
    s1.save();

    // Simulate frozen bun install: .bun-tag changes, package.json rewritten byte-identically, bun.lock/patch unchanged.
    rmSync(join(patDirA, '.bun-tag-1111111111111111'));
    writeFileSync(join(patDirA, '.bun-tag-2222222222222222'), '');
    writeFileSync(join(patDirA, 'package.json'), patManifest);

    const s2 = new IndexSession(idxDir, { project: rootA, install: rootA }, key, futureSince(), true, home);
    const e2 = s2.pkg(patDirA);
    expect(e2.provenance).toBeUndefined();
    e2.name = 'pat';
    e2.version = '1.0.0';
    e2.provenance = lockfileClassifier(rootA).classify(patDirA, { name: 'pat', version: '1.0.0' });
    expect(e2.provenance).toEqual({
      mode: 'identity',
      integrity: 'sha512-pat',
      patch: 'vendor-patches/pat@1.0.0.patch#.bun-tag-2222222222222222',
    });
    s2.save();

    // Sibling worktree B still has .bun-tag-1111111111111111 and must not reuse rootA's .bun-tag-2222222222222222.
    const sB = new IndexSession(idxDir, { project: rootB, install: rootB }, key, futureSince(), true, home);
    const eB = sB.pkg(patDirB);
    expect(eB.provenance).toBeUndefined();
    expect(lockfileClassifier(rootB).classify(patDirB, { name: 'pat', version: '1.0.0' })).toEqual({
      mode: 'identity',
      integrity: 'sha512-pat',
      patch: 'vendor-patches/pat@1.0.0.patch#.bun-tag-1111111111111111',
    });
  });

  test('IndexSession invalidates Bun globalStore closure, pkg, and part when .bun symlink retargets', () => {
    const base = mkdtempSync(join(tmpdir(), 'stim-fp-bun-idx-global-'));
    temps.push(base);
    const home = join(base, 'home');
    const idxDir = join(base, 'index');
    const rootA = join(base, 'wt-a');
    const rootB = join(base, 'wt-b');
    const storeA = join(base, '.bun/install/cache/links/reg@1.0.0+0a57719f75d98280-30f1804eac11bd72');
    const storeB = join(base, '.bun/install/cache/links/reg@1.0.0+0a57719f75d98280-ffffffffffffffff');
    const pkgA = join(storeA, 'node_modules/reg');
    const pkgB = join(storeB, 'node_modules/reg');
    const regManifest = JSON.stringify({ name: 'reg', version: '1.0.0' });
    mkdirSync(pkgA, { recursive: true });
    mkdirSync(pkgB, { recursive: true });
    writeFileSync(join(pkgA, 'package.json'), regManifest);
    writeFileSync(join(pkgB, 'package.json'), regManifest);

    const seedWorktree = (root: string, targetStore: string) => {
      mkdirSync(join(root, 'node_modules/.bun'), { recursive: true });
      mkdirSync(join(root, 'vendor-patches'), { recursive: true });
      writeFileSync(join(root, 'bun.lock'), bunLock);
      writeFileSync(join(root, 'vendor-patches/pat@1.0.0.patch'), '');
      writeFileSync(join(root, 'vendor-patches/comma,].patch'), '');
      symlinkSync(targetStore, join(root, 'node_modules/.bun/reg@1.0.0+0a57719f75d98280'), 'dir');
    };
    seedWorktree(rootA, storeA);
    seedWorktree(rootB, storeB);

    const key = { evaluator: 'test', runtime: 'node' };
    const futureSince = () => BigInt(Date.now() + 10_000) * 1_000_000n;

    // Session 1 in rootA caches closure, pkg, and a shareable autolinking part pointing at pkgA.
    const s1 = new IndexSession(idxDir, { project: rootA, install: rootA }, key, futureSince(), true, home);
    const e1 = s1.pkg(pkgA);
    e1.name = 'reg';
    e1.version = '1.0.0';
    e1.provenance = lockfileClassifier(rootA).classify(pkgA, { name: 'reg', version: '1.0.0' });
    expect(e1.provenance).toEqual({
      mode: 'identity',
      integrity: 'sha512-reg',
      resolved: 'bun-store:30f1804eac11bd72',
    });
    expect(s1.closure(() => ({ dirs: [pkgA], missing: [] }))).toEqual({ dirs: [pkgA], missing: [] });
    s1.keep('autolinking', {
      startedAtNs: '0',
      env: [],
      envNames: [],
      reads: [],
      output: { from: 'storeA' },
      wrapped: false,
      derived: {
        rows: [],
        packages: [pkgA],
        modules: [],
        opaque: [],
        enumerated: false,
        portable: true,
        autolinking: null,
      },
    });
    s1.save();

    // Sibling worktree B points to storeB: must not reuse storeA closure, pkg, or part.
    const sB = new IndexSession(idxDir, { project: rootB, install: rootB }, key, futureSince(), true, home);
    expect(sB.pkg(pkgA).provenance).toBeUndefined();
    expect(sB.part('autolinking', () => null)).toBeNull();
    let recomputedB = 0;
    expect(
      sB.closure(() => {
        recomputedB += 1;
        return { dirs: [pkgB], missing: [] };
      }),
    ).toEqual({ dirs: [pkgB], missing: [] });
    expect(recomputedB).toBe(1);

    // Retarget rootA's own .bun link from storeA to storeB while storeA remains intact on disk.
    rmSync(join(rootA, 'node_modules/.bun/reg@1.0.0+0a57719f75d98280'));
    symlinkSync(storeB, join(rootA, 'node_modules/.bun/reg@1.0.0+0a57719f75d98280'), 'dir');

    const s2 = new IndexSession(idxDir, { project: rootA, install: rootA }, key, futureSince(), true, home);
    expect(s2.pkg(pkgA).provenance).toBeUndefined();
    expect(s2.part('autolinking', () => null)).toBeNull();
    let recomputedA = 0;
    expect(
      s2.closure(() => {
        recomputedA += 1;
        return { dirs: [pkgB], missing: [] };
      }),
    ).toEqual({ dirs: [pkgB], missing: [] });
    expect(recomputedA).toBe(1);
  });

  test('traceReads keeps file reads inside Bun-patched packages so part() invalidates without derived.packages', () => {
    const base = mkdtempSync(join(tmpdir(), 'stim-fp-bun-trace-patch-'));
    temps.push(base);
    const home = join(base, 'home');
    const idxDir = join(base, 'index');
    const root = join(base, 'app');
    const patStore = join(root, 'node_modules/.bun/pat@1.0.0/node_modules/pat');
    const regStore = join(root, 'node_modules/.bun/reg@1.0.0/node_modules/reg');
    mkdirSync(patStore, { recursive: true });
    mkdirSync(regStore, { recursive: true });
    mkdirSync(join(root, 'vendor-patches'), { recursive: true });
    writeFileSync(join(root, 'bun.lock'), bunLock);
    writeFileSync(join(root, 'vendor-patches/pat@1.0.0.patch'), '--- a/native.json\n+++ b/native.json\n');
    writeFileSync(join(root, 'vendor-patches/comma,].patch'), '');
    const patManifest = JSON.stringify({ name: 'pat', version: '1.0.0' });
    writeFileSync(join(patStore, 'package.json'), patManifest);
    writeFileSync(join(patStore, 'native.json'), '{"v":1}');
    writeFileSync(join(patStore, '.bun-tag-1111111111111111'), '');
    writeFileSync(join(regStore, 'package.json'), JSON.stringify({ name: 'reg', version: '1.0.0' }));
    writeFileSync(join(regStore, 'native.json'), '{"v":1}');
    symlinkSync(patStore, join(root, 'node_modules/pat'), 'dir');
    symlinkSync(regStore, join(root, 'node_modules/reg'), 'dir');

    const roots = { project: root, install: root };
    const key = { evaluator: 'test', runtime: 'node' };
    const futureSince = () => BigInt(Date.now() + 10_000) * 1_000_000n;
    const reads = traceReads(
      [
        { path: join(root, 'node_modules/pat/native.json'), kind: 'file' },
        { path: join(root, 'node_modules/reg/native.json'), kind: 'file' },
      ],
      roots,
      futureSince(),
      false,
      packageRoot,
      () => true,
      new Map(),
      () => false,
    );
    expect(reads).not.toBeNull();
    // Patched Bun package keeps its file read; unpatched Bun package still collapses to kind: 'package'.
    expect(reads?.find((r) => r.path.includes('pat'))?.kind).toBe('file');
    expect(reads?.find((r) => r.path.includes('reg'))?.kind).toBe('package');

    const s1 = new IndexSession(idxDir, roots, key, futureSince(), true, home);
    s1.keep('config', {
      startedAtNs: '0',
      env: [],
      envNames: [],
      reads: reads ?? [],
      output: { v: 1 },
      wrapped: false,
      derived: {
        rows: [],
        packages: [],
        modules: [],
        opaque: [],
        enumerated: false,
        portable: true,
        autolinking: null,
      },
    });
    s1.save();

    // Reinstall updates the patched file and .bun-tag while keeping package.json byte-identical.
    rmSync(join(patStore, '.bun-tag-1111111111111111'));
    writeFileSync(join(patStore, '.bun-tag-2222222222222222'), '');
    writeFileSync(join(patStore, 'native.json'), '{"v":2}');
    writeFileSync(join(patStore, 'package.json'), patManifest);

    const s2 = new IndexSession(idxDir, roots, key, futureSince(), true, home);
    expect(s2.part('config', () => null)).toBeNull();
  });
});
