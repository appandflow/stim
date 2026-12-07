import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { staticInputs } from '../fingerprint/inputs.ts';
import { isUncertain, preimage, preimageHash, type Platform } from '../fingerprint/key.ts';

let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'stim-signing-fingerprint-')));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function write(path: string, text = 'bytes'): string {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return path;
}

function fingerprint(platform: Platform): string {
  const result = staticInputs({ root, tracked: null, expoResolves: false }, { platform });
  if (isUncertain(result)) throw new Error(result.uncertain);
  return preimageHash(preimage(platform, result.native, result.layout, result.inputs));
}

test.each([
  { path: 'android/app/release.keystore', platform: 'android' as const },
  { path: 'android/keystore.properties', platform: 'android' as const },
  { path: 'android/app/debug.keystore', platform: 'android' as const },
  { path: 'ios/client.p12', platform: 'ios' as const },
  { path: 'ios/App.mobileprovision', platform: 'ios' as const },
])('editing $path moves the $platform fingerprint', async ({ path, platform }) => {
  write('package.json', '{"name":"app","version":"1.0.0"}');
  write('android/build.gradle', 'x');
  write('ios/Podfile', 'x');
  write(path, 'one');
  const before = fingerprint(platform);
  write(path, 'two');
  expect(fingerprint(platform)).not.toBe(before);
});
