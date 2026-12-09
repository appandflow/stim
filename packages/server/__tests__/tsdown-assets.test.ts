import { readFileSync } from 'node:fs';
import { NATIVE_ASSETS } from '../tsdown-assets.ts';

test('copies every stim-host source file referenced by stim-host.ts', () => {
  const source = readFileSync(new URL('../src/stim-host.ts', import.meta.url), 'utf8');
  const referenced = Array.from(source.matchAll(/\bjoin\(sources,\s*['"]([^'"]+)['"]\)/g), (match) => match[1]);
  expect(referenced.length).toBeGreaterThan(0);
  for (const file of referenced) {
    expect(NATIVE_ASSETS.stimHost).toContain(file);
  }
});
