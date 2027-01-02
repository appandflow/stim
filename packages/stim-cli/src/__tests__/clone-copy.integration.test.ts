import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cloneOperationCopy } from '../engine/operation-exec.ts';
import { measureTree } from '../private-size.ts';
import { testContext } from './_context.ts';

const BYTES = 4 * 1024 * 1024;
let scratch: string;

beforeEach(() => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), 'stim-clone-copy-')));
  vi.stubEnv('STIM_HOME', join(scratch, 'home'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(scratch, { recursive: true, force: true });
});

function onApfs(dir: string): boolean {
  const device = execFileSync('/bin/df', ['-P', dir], { encoding: 'utf8' }).trim().split('\n').at(-1)?.split(/\s+/)[0];
  return execFileSync('/sbin/mount', { encoding: 'utf8' })
    .split('\n')
    .some((line) => line.startsWith(`${device} on `) && line.includes('(apfs'));
}

describe.skipIf(process.platform !== 'darwin')('cloneOperationCopy on APFS', () => {
  test('an app bundle and an APK share the blocks of their source, and the bundle keeps its links', async ({
    skip,
  }) => {
    skip(!onApfs(scratch), 'The temporary directory is not on an APFS volume.');
    const app = join(scratch, 'App.app');
    const apk = join(scratch, 'app.apk');
    const copies = join(scratch, 'copies');
    mkdirSync(app);
    mkdirSync(copies);
    writeFileSync(join(app, 'Native'), randomBytes(BYTES), { mode: 0o755 });
    symlinkSync('Native', join(app, 'Alias'));
    writeFileSync(apk, randomBytes(BYTES));

    await cloneOperationCopy(testContext(), app, join(copies, 'App.app'));
    await cloneOperationCopy(testContext(), apk, join(copies, 'app.apk'));

    expect(readFileSync(join(copies, 'App.app', 'Native')).equals(readFileSync(join(app, 'Native')))).toBe(true);
    expect(lstatSync(join(copies, 'App.app', 'Native')).mode & 0o777).toBe(0o755);
    expect(readlinkSync(join(copies, 'App.app', 'Alias'))).toBe('Native');
    expect(readFileSync(join(copies, 'app.apk')).equals(readFileSync(apk))).toBe(true);
    const size = await measureTree(copies, { timeoutMs: 60_000 });
    expect(size?.bytes).toBeGreaterThanOrEqual(2 * BYTES);
    expect(size?.privateBytes).toBeLessThan(BYTES);
  }, 120_000);
});
