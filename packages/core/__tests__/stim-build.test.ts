import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stimBuildDigest, stimBuildId } from '../state/stim-build.ts';

let temp: string;

beforeEach(() => {
  temp = mkdtempSync(join(tmpdir(), 'stim-build-'));
});

afterEach(() => {
  rmSync(temp, { recursive: true, force: true });
});

test('returns the manifest build id without hashing dist when the tree is stored under that build id', () => {
  const recorded = '0123456789ab';
  const tree = join(temp, recorded);
  const dist = join(tree, 'dist');
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, 'cli.mjs'), 'export const v = 1;\n');
  writeFileSync(
    join(tree, '.stim-manifest.json'),
    JSON.stringify({ format: 1, build: recorded, version: '1.0.0', engines: '>=22.12.0', schema: 1 }),
  );
  expect(stimBuildId(dist, temp)).toBe(recorded);
  expect(recorded).not.toBe(stimBuildDigest(dist)?.slice(0, 12));
});

test('hashes dist when a tree named by its recorded build sits outside the engine root', () => {
  const recorded = '0123456789ab';
  const root = join(temp, 'engine');
  const outside = join(temp, 'outside', recorded);
  const dist = join(outside, 'dist');
  mkdirSync(root);
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, 'cli.mjs'), 'export const v = 1;\n');
  writeFileSync(
    join(outside, '.stim-manifest.json'),
    JSON.stringify({ format: 1, build: recorded, version: '1.0.0', engines: '>=22.12.0', schema: 1 }),
  );
  const before = stimBuildId(dist, root);
  expect(before).toBe(stimBuildDigest(dist)?.slice(0, 12));
  expect(before).not.toBe(recorded);
  writeFileSync(join(dist, 'cli.mjs'), 'export const v = 2;\n');
  const after = stimBuildId(dist, root);
  expect(after).toBe(stimBuildDigest(dist)?.slice(0, 12));
  expect(after).not.toBe(before);
  expect(stimBuildId(dist, join(temp, 'missing'))).toBe(after);
});

test('hashes dist when a store entry is a symlink to a tree outside the engine root', () => {
  const recorded = '0123456789ab';
  const root = join(temp, 'engine');
  const outside = join(temp, 'outside', recorded);
  const outsideDist = join(outside, 'dist');
  mkdirSync(root);
  mkdirSync(outsideDist, { recursive: true });
  writeFileSync(join(outsideDist, 'cli.mjs'), 'export const v = 1;\n');
  writeFileSync(
    join(outside, '.stim-manifest.json'),
    JSON.stringify({ format: 1, build: recorded, version: '1.0.0', engines: '>=22.12.0', schema: 1 }),
  );
  const linked = join(root, recorded);
  symlinkSync(outside, linked, process.platform === 'win32' ? 'junction' : 'dir');
  const dist = join(linked, 'dist');

  const before = stimBuildId(dist, root);
  expect(before).toBe(stimBuildDigest(dist)?.slice(0, 12));
  expect(before).not.toBe(recorded);
  writeFileSync(join(outsideDist, 'cli.mjs'), 'export const v = 2;\n');
  const after = stimBuildId(dist, root);
  expect(after).toBe(stimBuildDigest(dist)?.slice(0, 12));
  expect(after).not.toBe(before);
});

test('hashes dist when the manifest sits in a tree that is not stored under its build id', () => {
  const dist = join(temp, 'copied', 'dist');
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, 'cli.mjs'), 'export const v = 1;\n');
  writeFileSync(join(temp, 'copied', '.stim-manifest.json'), JSON.stringify({ format: 1, build: '0123456789ab' }));
  expect(stimBuildId(dist, temp)).toBe(stimBuildDigest(dist)?.slice(0, 12));
});

test('hashes dist without a manifest so changing a dist file changes the id', () => {
  const dist = join(temp, 'dist');
  mkdirSync(dist);
  writeFileSync(join(dist, 'cli.mjs'), 'export const v = 1;\n');
  const before = stimBuildId(dist, temp);
  expect(before).toMatch(/^[0-9a-f]{12}$/);
  expect(before).toBe(stimBuildDigest(dist)?.slice(0, 12));
  writeFileSync(join(dist, 'cli.mjs'), 'export const v = 2;\n');
  const after = stimBuildId(dist, temp);
  expect(after).toMatch(/^[0-9a-f]{12}$/);
  expect(after).not.toBe(before);
});

test('returns null when dist is missing or not a directory even with a manifest present', () => {
  const tree = join(temp, '0123456789ab');
  const dist = join(tree, 'dist');
  mkdirSync(tree);
  writeFileSync(join(tree, '.stim-manifest.json'), JSON.stringify({ format: 1, build: '0123456789ab' }));
  expect(stimBuildId(dist, temp)).toBeNull();
  writeFileSync(dist, 'not a directory');
  expect(stimBuildId(dist, temp)).toBeNull();
});

test.each([
  ['too short', '0123456789a'],
  ['too long', '0123456789abc'],
  ['uppercase hex', '0123456789AB'],
])('falls back to hashing dist when the manifest build is %s', (_case, build) => {
  const tree = join(temp, build);
  const dist = join(tree, 'dist');
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, 'cli.mjs'), 'export const v = 1;\n');
  writeFileSync(join(tree, '.stim-manifest.json'), JSON.stringify({ format: 1, build }));
  expect(stimBuildId(dist, temp)).toBe(stimBuildDigest(dist)?.slice(0, 12));
});

test('falls back to hashing dist when the manifest is malformed JSON', () => {
  const tree = join(temp, '0123456789ab');
  const dist = join(tree, 'dist');
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, 'cli.mjs'), 'export const v = 1;\n');
  writeFileSync(join(tree, '.stim-manifest.json'), '{not json');
  expect(stimBuildId(dist, temp)).toBe(stimBuildDigest(dist)?.slice(0, 12));
});
