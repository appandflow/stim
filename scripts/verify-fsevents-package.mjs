import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const pin = JSON.parse(
  readFileSync(new URL('../packages/stim-cli/native/fsevents-release.json', import.meta.url), 'utf8'),
);
const entry = 'package/native/darwin/stim-fsevents';
const routerEntry = 'package/bin/stim.mjs';
const scratch = mkdtempSync(join(tmpdir(), 'stim-fsevents-package-'));
try {
  execFileSync('tar', ['-xzpf', resolve(process.argv[2]), '-C', scratch, entry, routerEntry, 'package/package.json']);
  const helper = join(scratch, entry);
  const mode = statSync(helper).mode & 0o777;
  if (mode !== 0o755) throw new Error(`Packed FSEvents helper mode is ${mode.toString(8)}, expected 755`);
  const digest = createHash('sha256').update(readFileSync(helper)).digest('hex');
  if (digest !== pin.binarySha256) throw new Error('Packed FSEvents helper does not match its pinned digest');
  const manifest = JSON.parse(readFileSync(join(scratch, 'package/package.json'), 'utf8'));
  if (manifest.bin?.stim !== 'bin/stim.mjs') throw new Error('Packed stim bin must be bin/stim.mjs');
  const routerMode = statSync(join(scratch, routerEntry)).mode & 0o777;
  if (routerMode !== 0o755) throw new Error(`Packed stim router mode is ${routerMode.toString(8)}, expected 755`);
  console.log(`Packed FSEvents helper ${pin.version}: mode 755, verified ${digest}`);
  const listed = execFileSync('tar', ['-tzf', resolve(process.argv[2])], { encoding: 'utf8' }).split('\n');
  const plugins = listed.filter(
    (path) => path.startsWith('package/dist/plugins/') || path === 'package/dist/shipped-plugins-digest.mjs',
  );
  if (plugins.length > 0) throw new Error(`Packed stim must ship no project plugin, but holds ${plugins.join(', ')}`);
  console.log('Packed stim bin: bin/stim.mjs, mode 755');
  console.log('Packed stim holds no dist/plugins and no shipped plugin digest');
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
