import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { dependencyInstall, dependencyLockfile } from '../dependency-install.ts';

test('finds no install for a project path that is not below the root', () => {
  const root = mkdtempSync(join(tmpdir(), 'stim-dependency-install-'));
  const elsewhere = mkdtempSync(join(tmpdir(), 'stim-dependency-install-'));
  try {
    writeFileSync(join(root, 'pnpm-lock.yaml'), 'lockfile');
    expect(dependencyInstall(root, elsewhere)).toBeNull();
    expect(dependencyLockfile(root, '../escape')).toBeNull();
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(elsewhere, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === 'win32')(
  'rejects lockfile symlinks outside the checkout and allows links contained inside it',
  () => {
    const root = mkdtempSync(join(tmpdir(), 'stim-dependency-install-'));
    const elsewhere = mkdtempSync(join(tmpdir(), 'stim-dependency-install-'));
    try {
      const outsideBun = join(elsewhere, 'bun.lock');
      const outsideNpm = join(elsewhere, 'package-lock.json');
      writeFileSync(outsideBun, 'outside-bun');
      writeFileSync(outsideNpm, '{}');
      symlinkSync(outsideBun, join(root, 'bun.lock'));
      symlinkSync(outsideNpm, join(root, 'package-lock.json'));

      expect(dependencyLockfile(root, '.', true)).toBeNull();
      expect(dependencyInstall(root, '.', process.env, '/usr/local/bin/bun')).toBeNull();
      expect(dependencyLockfile(root, '.', false)).toBeNull();
      expect(dependencyInstall(root)).toBeNull();

      mkdirSync(join(root, 'shared'));
      const insideNpm = join(root, 'shared', 'package-lock.json');
      writeFileSync(insideNpm, '{}');
      mkdirSync(join(root, 'app'));
      symlinkSync(insideNpm, join(root, 'app', 'package-lock.json'));

      expect(dependencyLockfile(root, 'app', false)).toEqual({ dir: 'app', file: 'package-lock.json' });
      expect(dependencyInstall(root, 'app')?.dir).toBe('app');
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(elsewhere, { recursive: true, force: true });
    }
  },
);
