import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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

test('returns the manifest build id without hashing dist when a valid manifest sits in the parent', () => {
  const dist = join(temp, 'dist');
  mkdirSync(dist);
  writeFileSync(join(dist, 'cli.mjs'), 'export const v = 1;\n');
  const hashed = stimBuildDigest(dist)?.slice(0, 12);
  const recorded = hashed === '0123456789ab' ? 'fedcba987654' : '0123456789ab';
  writeFileSync(
    join(temp, '.stim-manifest.json'),
    JSON.stringify({ format: 1, build: recorded, version: '1.0.0', engines: '>=22.12.0', schema: 1 }),
  );
  expect(stimBuildId(dist)).toBe(recorded);
  expect(stimBuildDigest(dist)?.slice(0, 12)).toBe(hashed);
});

test('hashes dist without a manifest so changing a dist file changes the id', () => {
  const dist = join(temp, 'dist');
  mkdirSync(dist);
  writeFileSync(join(dist, 'cli.mjs'), 'export const v = 1;\n');
  const before = stimBuildId(dist);
  expect(before).toMatch(/^[0-9a-f]{12}$/);
  expect(before).toBe(stimBuildDigest(dist)?.slice(0, 12));
  writeFileSync(join(dist, 'cli.mjs'), 'export const v = 2;\n');
  const after = stimBuildId(dist);
  expect(after).toMatch(/^[0-9a-f]{12}$/);
  expect(after).not.toBe(before);
});

test('returns null when dist is missing or not a directory even with a manifest present', () => {
  const dist = join(temp, 'dist');
  writeFileSync(join(temp, '.stim-manifest.json'), JSON.stringify({ format: 1, build: '0123456789ab' }));
  expect(stimBuildId(dist)).toBeNull();
  writeFileSync(dist, 'not a directory');
  expect(stimBuildId(dist)).toBeNull();
});

test.each([
  ['too short', JSON.stringify({ format: 1, build: '0123456789a' })],
  ['too long', JSON.stringify({ format: 1, build: '0123456789abc' })],
  ['uppercase hex', JSON.stringify({ format: 1, build: '0123456789AB' })],
  ['malformed JSON', '{not json'],
])('falls back to hashing dist when the manifest is %s', (_case, content) => {
  const dist = join(temp, 'dist');
  mkdirSync(dist);
  writeFileSync(join(dist, 'cli.mjs'), 'export const v = 1;\n');
  writeFileSync(join(temp, '.stim-manifest.json'), content);
  expect(stimBuildId(dist)).toBe(stimBuildDigest(dist)?.slice(0, 12));
});
