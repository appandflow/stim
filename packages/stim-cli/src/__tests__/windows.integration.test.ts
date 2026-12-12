import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readWindowsRecord, windowsAppState } from '@stim-cli/core/state';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { runWindows } from '../commands/windows.ts';
import { reclaimProject } from '../devices/reclaim.ts';
import { inspectProcessIdentity } from '../process-identity.ts';
import { stopWindowsApp } from '../windows/stop.ts';
import { workspaceDir } from '../workspace/paths.ts';
import { testContext } from './_context.ts';

const CLI_ENTRY = fileURLToPath(new URL('../../dist/cli.mjs', import.meta.url));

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

test('CLI windows --plan --json discovers standalone .csproj, Cargo, and .stim.json roots', async () => {
  const cases = [
    {
      name: 'dotnet',
      setup: (projectRoot: string) => {
        writeFileSync(
          join(projectRoot, 'Standalone.csproj'),
          `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <OutputType>WinExe</OutputType>
    <TargetFramework>net9.0-windows</TargetFramework>
    <AssemblyName>StandaloneWin</AssemblyName>
  </PropertyGroup>
</Project>
`,
        );
      },
      expectedProduct: 'StandaloneWin',
    },
    {
      name: 'cargo',
      setup: (projectRoot: string) => {
        mkdirSync(join(projectRoot, 'src'), { recursive: true });
        writeFileSync(join(projectRoot, 'Cargo.toml'), '[package]\nname = "cargo-win"\nversion = "0.1.0"\n');
        writeFileSync(join(projectRoot, 'src', 'main.rs'), 'fn main() {}\n');
      },
      expectedProduct: 'cargo-win',
    },
    {
      name: 'custom',
      setup: (projectRoot: string) => {
        writeFileSync(
          join(projectRoot, '.stim.json'),
          JSON.stringify({
            windows: {
              buildCommand: 'dotnet build -c Debug',
              executable: 'bin/Debug/CustomWin.exe',
            },
          }),
        );
      },
      expectedProduct: 'CustomWin',
    },
  ];

  for (const item of cases) {
    const projectRoot = join(dir, `standalone-${item.name}`);
    mkdirSync(projectRoot, { recursive: true });
    item.setup(projectRoot);
    const stdout = execFileSync(process.execPath, [CLI_ENTRY, 'windows', '--plan', '--json'], {
      cwd: projectRoot,
      env: { ...process.env, STIM_HOME: stimHome },
      encoding: 'utf8',
    });
    const parsed: unknown = JSON.parse(stdout);
    expect(parsed).toMatchObject({ platform: 'windows', product: item.expectedProduct });
  }
}, 30_000);

test.skipIf(process.platform !== 'win32')(
  'builds, stages, registers actual executable PID inside Job Object, and stops cleanly including descendants',
  async () => {
    const selfPidFile = join(dir, 'self.pid');
    const markerFile = join(dir, 'child.pid');
    const buildScript = join(root, 'build.mjs');
    const appScript = join(root, 'app-loop.mjs');
    writeFileSync(
      appScript,
      `import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(selfPidFile)}, String(process.pid));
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
    while ((!existsSync(markerFile) || !existsSync(selfPidFile)) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(existsSync(selfPidFile)).toBe(true);
    expect(existsSync(markerFile)).toBe(true);
    const actualExePid = Number(readFileSync(selfPidFile, 'utf8').trim());
    expect(record.app?.pid).toBe(actualExePid);
    const childPid = Number(readFileSync(markerFile, 'utf8').trim());
    expect(childPid).toBeGreaterThan(0);

    const reclaimed = await reclaimProject(root, { operation: ctx });
    expect(reclaimed.keptEntry).toBe(false);
    expect(existsSync(workspaceDir(root))).toBe(false);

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

test.skipIf(process.platform !== 'win32')(
  'cancelling a Windows build drains its child processes and releases claims cleanly',
  async () => {
    const childPidFile = join(dir, 'build-child.pid');
    const buildScript = join(root, 'slow-build.mjs');
    writeFileSync(
      buildScript,
      `import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { stdio: 'ignore' });
writeFileSync(${JSON.stringify(childPidFile)}, String(child.pid));
setInterval(() => {}, 60000);
`,
    );
    writeFileSync(
      join(root, '.stim.json'),
      JSON.stringify({
        windows: {
          product: 'CancelBuildApp',
          buildCommand: `"${process.execPath}" "${buildScript}"`,
          executable: 'out/CancelBuildApp.exe',
        },
      }),
    );

    const ac = new AbortController();
    const ctx = testContext({ cwd: root, env: { ...process.env, STIM_HOME: stimHome }, signal: ac.signal });
    const run = runWindows(ctx, root, () => {});
    const deadline = Date.now() + 15_000;
    while (!existsSync(childPidFile) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(existsSync(childPidFile)).toBe(true);
    const buildChildPid = Number(readFileSync(childPidFile, 'utf8').trim());
    ac.abort();

    await expect(run).rejects.toThrow(/cancelled/i);
    let alive = true;
    try {
      process.kill(buildChildPid, 0);
    } catch {
      alive = false;
    }
    expect(alive).toBe(false);
  },
  60_000,
);
