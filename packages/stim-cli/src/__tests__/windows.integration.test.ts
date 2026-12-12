import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readWindowsRecord, windowsAppState } from '@stim-cli/core/state';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { runWindows } from '../commands/windows.ts';
import { inspectProcessIdentity } from '../process-identity.ts';
import { stopWindowsApp } from '../windows/stop.ts';
import { testContext } from './_context.ts';

let dir: string;
let root: string;
let stimHome: string;
let prevStimHome: string | undefined;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'stim-windows-int-')));
  root = join(dir, 'repo');
  stimHome = join(dir, 'stim-home');
  mkdirSync(root, { recursive: true });
  mkdirSync(stimHome, { recursive: true });
  prevStimHome = process.env.STIM_HOME;
  process.env.STIM_HOME = stimHome;
});

afterEach(async () => {
  try {
    if (existsSync(root)) await stopWindowsApp(root);
  } catch {}
  if (prevStimHome === undefined) delete process.env.STIM_HOME;
  else process.env.STIM_HOME = prevStimHome;
  rmSync(dir, { recursive: true, force: true });
});

test.skipIf(process.platform !== 'win32')(
  'builds, stages, supervises inside a Windows Job Object, and stops cleanly including child processes',
  async () => {
    const markerFile = join(dir, 'child.pid');
    const buildScript = join(root, 'build.mjs');
    const appScript = join(root, 'app-loop.mjs');
    writeFileSync(
      appScript,
      `import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { stdio: 'ignore' });
writeFileSync(${JSON.stringify(markerFile)}, String(child.pid));
console.log('windows-app-ready');
setInterval(() => {}, 60000);
`,
    );
    writeFileSync(
      buildScript,
      `import { copyFileSync, mkdirSync } from 'node:fs';
mkdirSync(${JSON.stringify(join(root, 'out'))}, { recursive: true });
copyFileSync(process.execPath, ${JSON.stringify(join(root, 'out', 'TestWinApp.exe'))});
`,
    );
    writeFileSync(
      join(root, '.stim.json'),
      JSON.stringify({
        windows: {
          product: 'TestWinApp',
          buildCommand: `"${process.execPath}" "${buildScript}"`,
          executable: 'out/TestWinApp.exe',
          arguments: [appScript],
        },
      }),
    );

    const ctx = testContext({ cwd: root, env: { ...process.env, STIM_HOME: stimHome } });
    const record = await runWindows(ctx, root, () => {});
    expect(record.product).toBe('TestWinApp');
    expect(record.build.state).toBe('ok');
    expect(existsSync(record.executable)).toBe(true);
    expect(record.app?.pid).toBeGreaterThan(0);

    const state = windowsAppState(readWindowsRecord(root));
    expect(state?.state).toBe('running');

    const deadline = Date.now() + 10_000;
    while (!existsSync(markerFile) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(existsSync(markerFile)).toBe(true);
    const childPid = Number(readFileSync(markerFile, 'utf8').trim());
    expect(childPid).toBeGreaterThan(0);

    const stopped = await stopWindowsApp(root, ctx);
    expect(stopped).toBe(true);

    expect(record.app).toBeDefined();
    expect(record.app ? inspectProcessIdentity(record.app) : 'missing').toBe('gone');
    let childAlive = true;
    try {
      process.kill(childPid, 0);
    } catch {
      childAlive = false;
    }
    expect(childAlive).toBe(false);
  },
  60_000,
);
