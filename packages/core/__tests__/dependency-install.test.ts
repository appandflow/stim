import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dependencyInstall } from '../dependency-install.ts';

test('finds no install for a project path that is not below the root', () => {
  const root = mkdtempSync(join(tmpdir(), 'stim-dependency-install-'));
  const elsewhere = mkdtempSync(join(tmpdir(), 'stim-dependency-install-'));
  try {
    writeFileSync(join(root, 'pnpm-lock.yaml'), 'lockfile');
    expect(dependencyInstall(root, elsewhere)).toBeNull();
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(elsewhere, { recursive: true, force: true });
  }
});

test('an edited install script, or a script it runs, changes the install digest', () => {
  const root = mkdtempSync(join(tmpdir(), 'stim-dependency-install-'));
  const digest = (scripts: Record<string, string>) => {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts }));
    return dependencyInstall(root)?.digest;
  };
  try {
    writeFileSync(join(root, 'package-lock.json'), '{}');
    const base = { postinstall: 'npm run setup', setup: 'node fetch.js', ios: 'expo run:ios' };
    expect(digest({ ...base, postinstall: 'npm run setup && husky' })).not.toBe(digest(base));
    expect(digest({ ...base, setup: 'node fetch.js --v2' })).not.toBe(digest(base));
    expect(digest({ ...base, ios: 'expo run:ios --device' })).toBe(digest(base));
    const quoted = { ...base, postinstall: 'npm run "setup"' };
    expect(digest({ ...quoted, setup: 'node fetch.js --v2' })).not.toBe(digest(quoted));
    expect(digest({ ...base, prepublish: 'node build.js' })).not.toBe(digest(base));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
