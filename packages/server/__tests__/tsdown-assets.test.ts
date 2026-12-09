import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { copyNativeAssets } from '../tsdown-assets.ts';

test('copies every stim-host source file that stim-host.ts compiles', () => {
  const source = readFileSync(new URL('../src/stim-host.ts', import.meta.url), 'utf8');
  const referenced = Array.from(source.matchAll(/\bjoin\(sources,\s*['"]([^'"]+)['"]\)/g), (match) => match[1] ?? '');
  expect(referenced.length).toBeGreaterThan(0);
  const dist = mkdtempSync(join(tmpdir(), 'stim-native-assets-'));
  try {
    copyNativeAssets(fileURLToPath(new URL('..', import.meta.url)), dist);
    for (const file of referenced) expect(existsSync(join(dist, 'stim-host', file))).toBe(true);
  } finally {
    rmSync(dist, { recursive: true, force: true });
  }
});
