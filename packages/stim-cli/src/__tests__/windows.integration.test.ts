import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSlotsDir, readBuildLedger, readWindowsRecord, windowsAppState } from '@stim-cli/core/state';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { runWindows } from '../commands/windows.ts';
import { reclaimProject } from '../devices/reclaim.ts';
import { releaseBuildSlot, tryAcquireBuildSlot } from '../engine/build-slots.ts';
import { WorkspaceProcessCleanupError } from '../engine/workspace-process-lock.ts';
import { getExecutor, resetExecutor, setExecutor } from '../exec.ts';
import { readClaimSet } from '../ownership-claim.ts';
import { inspectProcessIdentity, waitForProcessExit } from '../process-identity.ts';
import { windowsRuntimeClaim } from '../windows/state.ts';
import { stopWindowsApp } from '../windows/stop.ts';
import { workspaceDir } from '../workspace/paths.ts';
import { readWorkspaceState } from '../workspace/workspace-state.ts';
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
    expect(readWorkspaceState(root)?.activeBuild).toBeUndefined();
    const ledger = readBuildLedger();
    expect(ledger.some((entry) => entry.platform === 'windows' && entry.outcome === 'succeeded')).toBe(true);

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
    expect(readWindowsRecord(root)?.build.errorCode).toBe('STIM_CANCELLED');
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

test.skipIf(process.platform !== 'win32')(
  'concurrent stim stop CLI cancels an active stim windows CLI build and drains its child tree',
  async () => {
    const childPidFile = join(dir, 'cli-stop-child.pid');
    const buildScript = join(root, 'cli-slow-build.mjs');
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
          product: 'CliStopApp',
          buildCommand: `"${process.execPath}" "${buildScript}"`,
          executable: 'out/CliStopApp.exe',
        },
      }),
    );

    const env = { ...process.env, STIM_HOME: stimHome };
    const winCli = spawn(process.execPath, [CLI_ENTRY, 'windows'], {
      cwd: root,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const exited = new Promise<number | null>((resolve) => winCli.once('close', (code) => resolve(code)));
    try {
      const deadline = Date.now() + 20_000;
      while (!existsSync(childPidFile) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(existsSync(childPidFile)).toBe(true);
      const buildChildPid = Number(readFileSync(childPidFile, 'utf8').trim());

      execFileSync(process.execPath, [CLI_ENTRY, 'stop'], {
        cwd: root,
        env,
        encoding: 'utf8',
        timeout: 30_000,
      });

      const exitCode = await exited;
      expect(exitCode).not.toBe(0);
      expect(readWindowsRecord(root)?.build.errorCode).toBe('STIM_CANCELLED');
      expect(readBuildLedger().some((entry) => entry.platform === 'windows' && entry.outcome === 'cancelled')).toBe(
        true,
      );
      let alive = true;
      try {
        process.kill(buildChildPid, 0);
      } catch {
        alive = false;
      }
      expect(alive).toBe(false);
    } finally {
      if (winCli.exitCode === null) {
        try {
          winCli.kill('SIGKILL');
        } catch {}
      }
    }
  },
  60_000,
);

test.skipIf(process.platform !== 'win32')(
  'respects concurrency.maxBuilds across worktrees and retains claims on unconfirmed drain',
  async () => {
    const buildStartedFile = join(dir, 'slot-build-started');
    const buildScript = join(root, 'slot-build.mjs');
    writeFileSync(
      buildScript,
      `import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(buildStartedFile)}, 'started');
mkdirSync(${JSON.stringify(join(root, 'out'))}, { recursive: true });
copyFileSync(process.execPath, ${JSON.stringify(join(root, 'out', 'SlotWinApp.exe'))});
`,
    );
    const appScript = join(root, 'slot-app.mjs');
    writeFileSync(appScript, 'setInterval(() => {}, 60000);\n');
    writeFileSync(
      join(root, '.stim.json'),
      JSON.stringify({
        windows: {
          product: 'SlotWinApp',
          buildCommand: `"${process.execPath}" "${buildScript}"`,
          executable: 'out/SlotWinApp.exe',
          arguments: [appScript],
        },
      }),
    );

    const prevMaxBuilds = process.env.STIM_MAX_BUILDS;
    process.env.STIM_MAX_BUILDS = '1';
    const held = tryAcquireBuildSlot({ max: 1, root: join(dir, 'other-worktree') });
    expect(held).toBeTruthy();
    try {
      const ctx = testContext({ cwd: root, env: { ...process.env, STIM_HOME: stimHome, STIM_MAX_BUILDS: '1' } });
      const run = runWindows(ctx, root, () => {});
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(existsSync(buildStartedFile)).toBe(false);
      releaseBuildSlot(held);
      const record = await run;
      expect(record.build.state).toBe('ok');
      expect(existsSync(buildStartedFile)).toBe(true);
      await stopWindowsApp(root);
    } finally {
      releaseBuildSlot(held);
      if (prevMaxBuilds === undefined) delete process.env.STIM_MAX_BUILDS;
      else process.env.STIM_MAX_BUILDS = prevMaxBuilds;
    }

    const base = getExecutor();
    setExecutor({
      ...base,
      spawn(file, args, opts) {
        const startedIdx = args.indexOf('-StartedPath');
        const startedPath = startedIdx >= 0 ? args[startedIdx + 1] : undefined;
        if (startedPath) {
          writeFileSync(startedPath, '');
          return base.spawn(process.execPath, ['-e', 'process.exit(0)'], opts);
        }
        return base.spawn(file, args, opts);
      },
    });
    try {
      const ctx = testContext({ cwd: root, env: { ...process.env, STIM_HOME: stimHome } });
      await expect(runWindows(ctx, root, () => {})).rejects.toBeInstanceOf(WorkspaceProcessCleanupError);
      const nativeClaims = readClaimSet(join(workspaceDir(root), 'native-run.lock'));
      const launchClaims = readClaimSet(join(workspaceDir(root), 'windows-launch.lock'));
      const slotClaims = readClaimSet(join(buildSlotsDir(), 'slot-0'));
      expect(nativeClaims.unresolved.length + nativeClaims.live.length).toBeGreaterThan(0);
      expect(launchClaims.unresolved.length + launchClaims.live.length).toBeGreaterThan(0);
      expect(slotClaims.unresolved.length + slotClaims.live.length).toBeGreaterThan(0);
    } finally {
      resetExecutor();
    }
  },
  60_000,
);

test.skipIf(process.platform !== 'win32')(
  'unconfirmed app drain after supervisor exit keeps runtime claim unresolved so stop refuses and reclaim preserves workspace',
  async () => {
    const buildScript = join(root, 'app-drain-build.mjs');
    const appScript = join(root, 'app-drain-loop.mjs');
    writeFileSync(appScript, 'setInterval(() => {}, 60000);\n');
    writeFileSync(
      buildScript,
      `import { copyFileSync, mkdirSync } from 'node:fs';
mkdirSync(${JSON.stringify(join(root, 'out'))}, { recursive: true });
copyFileSync(process.execPath, ${JSON.stringify(join(root, 'out', 'DrainApp.exe'))});
`,
    );
    writeFileSync(
      join(root, '.stim.json'),
      JSON.stringify({
        windows: {
          product: 'DrainApp',
          buildCommand: `"${process.execPath}" "${buildScript}"`,
          executable: 'out/DrainApp.exe',
          arguments: [appScript],
        },
      }),
    );

    const ctx = testContext({ cwd: root, env: { ...process.env, STIM_HOME: stimHome } });
    const record = await runWindows(ctx, root, () => {});
    expect(record.supervisor).toBeDefined();
    expect(record.app).toBeDefined();
    if (!record.supervisor || !record.app) throw new Error('expected supervisor and app records');

    try {
      process.kill(record.supervisor.pid, 'SIGKILL');
    } catch {}
    try {
      process.kill(record.app.pid, 'SIGKILL');
    } catch {}
    expect(await waitForProcessExit(record.supervisor, 10_000)).toBe(true);
    expect(await waitForProcessExit(record.app, 10_000)).toBe(true);

    const runtimeClaims = readClaimSet(windowsRuntimeClaim(root));
    expect(runtimeClaims.unresolved.length).toBeGreaterThan(0);
    await expect(stopWindowsApp(root)).rejects.toThrow(/cannot be released/i);
    const reclaimed = await reclaimProject(root, { operation: ctx });
    expect(reclaimed.keptEntry).toBe(true);
    expect(existsSync(workspaceDir(root))).toBe(true);
  },
  60_000,
);
