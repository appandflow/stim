import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSlotsDir, linuxAppState, readBuildLedger, readLinuxRecord } from '@stim-cli/core/state';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { runLinux } from '../commands/linux.ts';
import { reclaimProject } from '../devices/reclaim.ts';
import { releaseBuildSlot, tryAcquireBuildSlot } from '../engine/build-slots.ts';
import { WorkspaceProcessCleanupError } from '../engine/workspace-process-lock.ts';
import { waitForLinuxRegistration } from '../linux/registration.ts';
import { linuxDir, linuxLogFile, linuxProcess, linuxRuntimeClaim } from '../linux/state.ts';
import { stopLinuxApp } from '../linux/stop.ts';
import { processGroupAlive, readClaimSet } from '../ownership-claim.ts';
import { inspectProcessIdentity, waitForProcessExit } from '../process-identity.ts';
import { ensureWorkspaceStorage, workspaceDir } from '../workspace/paths.ts';
import { readWorkspaceState, writeWorkspaceStateAsync } from '../workspace/workspace-state.ts';
import { testContext } from './_context.ts';

const CLI_ENTRY = fileURLToPath(new URL('../../dist/cli.mjs', import.meta.url));
const LINUX_RUN_ENTRY = fileURLToPath(new URL('../../dist/linux-run.mjs', import.meta.url));

let dir: string;
let root: string;
let stimHome: string;
let prevStimHome: string | undefined;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'stim-linux-int-')));
  root = join(dir, 'repo');
  stimHome = join(dir, 'stim-home');
  mkdirSync(root, { recursive: true });
  mkdirSync(stimHome, { recursive: true });
  prevStimHome = process.env.STIM_HOME;
  process.env.STIM_HOME = stimHome;
});

afterEach(async () => {
  try {
    if (existsSync(root)) await stopLinuxApp(root);
  } catch {}
  if (prevStimHome === undefined) delete process.env.STIM_HOME;
  else process.env.STIM_HOME = prevStimHome;
  rmSync(dir, { recursive: true, force: true });
});

test('CLI linux --plan --json discovers standalone Cargo, Meson, CMake, and .stim.json roots', async () => {
  const cases = [
    {
      name: 'cargo',
      setup: (projectRoot: string) => {
        mkdirSync(join(projectRoot, 'src'), { recursive: true });
        writeFileSync(join(projectRoot, 'Cargo.toml'), '[package]\nname = "cargo-linux"\nversion = "0.1.0"\n');
        writeFileSync(join(projectRoot, 'src', 'main.rs'), 'fn main() {}\n');
      },
      expectedProduct: 'cargo-linux',
    },
    {
      name: 'meson',
      setup: (projectRoot: string) => {
        writeFileSync(
          join(projectRoot, 'meson.build'),
          "project('meson-linux', 'c')\nexecutable('meson-linux', 'main.c')\n",
        );
      },
      expectedProduct: 'meson-linux',
    },
    {
      name: 'cmake',
      setup: (projectRoot: string) => {
        writeFileSync(
          join(projectRoot, 'CMakeLists.txt'),
          'project(cmake-linux C)\nadd_executable(cmake-linux main.c)\n',
        );
      },
      expectedProduct: 'cmake-linux',
    },
    {
      name: 'custom',
      setup: (projectRoot: string) => {
        writeFileSync(
          join(projectRoot, '.stim.json'),
          JSON.stringify({
            linux: {
              buildCommand: 'cargo build',
              executable: 'target/debug/custom-linux',
            },
          }),
        );
      },
      expectedProduct: 'custom-linux',
    },
  ];

  for (const item of cases) {
    const projectRoot = join(dir, `standalone-${item.name}`);
    mkdirSync(projectRoot, { recursive: true });
    item.setup(projectRoot);
    const stdout = execFileSync(process.execPath, [CLI_ENTRY, 'linux', '--plan', '--json'], {
      cwd: projectRoot,
      env: { ...process.env, STIM_HOME: stimHome },
      encoding: 'utf8',
    });
    const parsed: unknown = JSON.parse(stdout);
    expect(parsed).toMatchObject({ platform: 'linux', product: item.expectedProduct });
  }
}, 30_000);

test.skipIf(process.platform !== 'linux')(
  'builds, stages, supervises Linux app in its own POSIX process group, streams linux.ndjson, and stops cleanly including descendants',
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
console.log('linux-app-ready');
console.error('linux-app-stderr');
setInterval(() => {}, 60000);
`,
    );
    writeFileSync(
      buildScript,
      `import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
mkdirSync(${JSON.stringify(join(root, 'out'))}, { recursive: true });
copyFileSync(process.execPath, ${JSON.stringify(join(root, 'out', 'TestLinuxApp'))});
chmodSync(${JSON.stringify(join(root, 'out', 'TestLinuxApp'))}, 0o755);
writeFileSync(${JSON.stringify(join(root, 'out', 'libdemo.so'))}, 'fake-so');
`,
    );
    writeFileSync(
      join(root, '.stim.json'),
      JSON.stringify({
        linux: {
          product: 'TestLinuxApp',
          buildCommand: `"${process.execPath}" "${buildScript}"`,
          executable: 'out/TestLinuxApp',
          arguments: [appScript],
        },
      }),
    );

    const ctx = testContext({ cwd: root, env: { ...process.env, STIM_HOME: stimHome } });
    const record = await runLinux(ctx, root, () => {});
    expect(record.product).toBe('TestLinuxApp');
    expect(record.build.state).toBe('ok');
    expect(existsSync(record.executable)).toBe(true);
    expect(existsSync(join(record.appDir, 'libdemo.so'))).toBe(true);
    expect(record.app?.pid).toBeGreaterThan(0);

    const state = linuxAppState(readLinuxRecord(root));
    expect(state?.state).toBe('running');
    expect(readWorkspaceState(root)?.activeBuild).toBeUndefined();
    const ledger = readBuildLedger();
    expect(ledger.some((entry) => entry.platform === 'linux' && entry.outcome === 'succeeded')).toBe(true);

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

    const logDeadline = Date.now() + 10_000;
    let ndjsonText = '';
    while (Date.now() < logDeadline) {
      if (existsSync(linuxLogFile(root))) {
        ndjsonText = readFileSync(linuxLogFile(root), 'utf8');
        if (ndjsonText.includes('linux-app-ready') && ndjsonText.includes('linux-app-stderr')) break;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(ndjsonText).toContain('linux-app-ready');
    expect(ndjsonText).toContain('linux-app-stderr');

    const statusOut = execFileSync(process.execPath, [CLI_ENTRY, 'status', '--json'], {
      cwd: root,
      env: { ...process.env, STIM_HOME: stimHome },
      encoding: 'utf8',
    });
    const statusJson: unknown = JSON.parse(statusOut);
    expect(statusJson).toMatchObject({
      environments: expect.arrayContaining([
        expect.objectContaining({
          path: root,
          linux: expect.objectContaining({ state: 'running', product: 'TestLinuxApp' }),
        }),
      ]),
    });

    const reclaimed = await reclaimProject(root, { operation: ctx });
    expect(reclaimed.keptEntry).toBe(false);
    expect(existsSync(workspaceDir(root))).toBe(false);

    expect(record.app).toBeDefined();
    expect(record.app ? inspectProcessIdentity(record.app) : 'missing').toBe('gone');
    expect(processGroupAlive(actualExePid)).toBe(false);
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

test.skipIf(process.platform !== 'linux')(
  'cancelling a Linux build drains its process-group descendants and releases claims cleanly',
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
        linux: {
          product: 'CancelBuildApp',
          buildCommand: `"${process.execPath}" "${buildScript}"`,
          executable: 'out/CancelBuildApp',
        },
      }),
    );

    const ac = new AbortController();
    const ctx = testContext({ cwd: root, env: { ...process.env, STIM_HOME: stimHome }, signal: ac.signal });
    const run = runLinux(ctx, root, () => {});
    const deadline = Date.now() + 15_000;
    while (!existsSync(childPidFile) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(existsSync(childPidFile)).toBe(true);
    const buildChildPid = Number(readFileSync(childPidFile, 'utf8').trim());
    ac.abort();

    await expect(run).rejects.toThrow(/cancelled/i);
    expect(readLinuxRecord(root)?.build.errorCode).toBe('STIM_CANCELLED');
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

test.skipIf(process.platform !== 'linux')(
  'concurrent stim stop CLI cancels an active stim linux CLI build and drains its child process group',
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
        linux: {
          product: 'CliStopApp',
          buildCommand: `"${process.execPath}" "${buildScript}"`,
          executable: 'out/CliStopApp',
        },
      }),
    );

    const env = { ...process.env, STIM_HOME: stimHome };
    const linuxCli = spawn(process.execPath, [CLI_ENTRY, 'linux'], {
      cwd: root,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const exited = new Promise<number | null>((resolve) => linuxCli.once('close', (code) => resolve(code)));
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
      expect(readLinuxRecord(root)?.build.errorCode).toBe('STIM_CANCELLED');
      expect(readBuildLedger().some((entry) => entry.platform === 'linux' && entry.outcome === 'cancelled')).toBe(true);
      let alive = true;
      try {
        process.kill(buildChildPid, 0);
      } catch {
        alive = false;
      }
      expect(alive).toBe(false);
    } finally {
      if (linuxCli.exitCode === null) {
        try {
          linuxCli.kill('SIGKILL');
        } catch {}
      }
    }
  },
  60_000,
);

test.skipIf(process.platform !== 'linux')(
  'respects concurrency.maxBuilds across worktrees and retains claims when a build process group fails to drain',
  async () => {
    const buildStartedFile = join(dir, 'slot-build-started');
    const buildScript = join(root, 'slot-build.mjs');
    writeFileSync(
      buildScript,
      `import { chmodSync, copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(buildStartedFile)}, 'started');
mkdirSync(${JSON.stringify(join(root, 'out'))}, { recursive: true });
copyFileSync(process.execPath, ${JSON.stringify(join(root, 'out', 'SlotLinuxApp'))});
chmodSync(${JSON.stringify(join(root, 'out', 'SlotLinuxApp'))}, 0o755);
`,
    );
    const appScript = join(root, 'slot-app.mjs');
    writeFileSync(appScript, 'setInterval(() => {}, 60000);\n');
    writeFileSync(
      join(root, '.stim.json'),
      JSON.stringify({
        linux: {
          product: 'SlotLinuxApp',
          buildCommand: `"${process.execPath}" "${buildScript}"`,
          executable: 'out/SlotLinuxApp',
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
      const run = runLinux(ctx, root, () => {});
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(existsSync(buildStartedFile)).toBe(false);
      releaseBuildSlot(held);
      const record = await run;
      expect(record.build.state).toBe('ok');
      expect(existsSync(buildStartedFile)).toBe(true);
      await stopLinuxApp(root);
    } finally {
      releaseBuildSlot(held);
      if (prevMaxBuilds === undefined) delete process.env.STIM_MAX_BUILDS;
      else process.env.STIM_MAX_BUILDS = prevMaxBuilds;
    }

    const lingerPidFile = join(dir, 'linger.pid');
    const lingerBuildScript = join(root, 'linger-build.mjs');
    writeFileSync(
      lingerBuildScript,
      `import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { stdio: 'ignore' });
writeFileSync(${JSON.stringify(lingerPidFile)}, String(child.pid));
child.unref();
process.exit(0);
`,
    );
    writeFileSync(
      join(root, '.stim.json'),
      JSON.stringify({
        linux: {
          product: 'LingerBuildApp',
          buildCommand: `"${process.execPath}" "${lingerBuildScript}"`,
          executable: 'out/LingerBuildApp',
        },
      }),
    );

    try {
      const ctx = testContext({ cwd: root, env: { ...process.env, STIM_HOME: stimHome } });
      await expect(runLinux(ctx, root, () => {})).rejects.toBeInstanceOf(WorkspaceProcessCleanupError);
      const nativeClaims = readClaimSet(join(workspaceDir(root), 'native-run.lock'));
      const launchClaims = readClaimSet(join(workspaceDir(root), 'linux-launch.lock'));
      const slotClaims = readClaimSet(join(buildSlotsDir(), 'slot-0'));
      expect(nativeClaims.unresolved.length + nativeClaims.live.length).toBeGreaterThan(0);
      expect(launchClaims.unresolved.length + launchClaims.live.length).toBeGreaterThan(0);
      expect(slotClaims.unresolved.length + slotClaims.live.length).toBeGreaterThan(0);
    } finally {
      if (existsSync(lingerPidFile)) {
        const pid = Number(readFileSync(lingerPidFile, 'utf8').trim());
        if (Number.isInteger(pid) && pid > 1) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {}
        }
      }
    }
  },
  60_000,
);

test.skipIf(process.platform !== 'linux')(
  'unconfirmed app drain after supervisor SIGKILL keeps runtime claim unresolved so stop refuses and reclaim preserves workspace',
  async () => {
    const buildScript = join(root, 'app-drain-build.mjs');
    const appScript = join(root, 'app-drain-loop.mjs');
    writeFileSync(appScript, 'setInterval(() => {}, 60000);\n');
    writeFileSync(
      buildScript,
      `import { chmodSync, copyFileSync, mkdirSync } from 'node:fs';
mkdirSync(${JSON.stringify(join(root, 'out'))}, { recursive: true });
copyFileSync(process.execPath, ${JSON.stringify(join(root, 'out', 'DrainLinuxApp'))});
chmodSync(${JSON.stringify(join(root, 'out', 'DrainLinuxApp'))}, 0o755);
`,
    );
    writeFileSync(
      join(root, '.stim.json'),
      JSON.stringify({
        linux: {
          product: 'DrainLinuxApp',
          buildCommand: `"${process.execPath}" "${buildScript}"`,
          executable: 'out/DrainLinuxApp',
          arguments: [appScript],
        },
      }),
    );

    const ctx = testContext({ cwd: root, env: { ...process.env, STIM_HOME: stimHome } });
    const record = await runLinux(ctx, root, () => {});
    expect(record.supervisor).toBeDefined();
    expect(record.app).toBeDefined();
    if (!record.supervisor || !record.app) throw new Error('expected supervisor and app records');

    try {
      process.kill(record.supervisor.pid, 'SIGKILL');
    } catch {}
    try {
      process.kill(-record.app.pid, 'SIGKILL');
    } catch {}
    expect(await waitForProcessExit(record.supervisor, 10_000)).toBe(true);
    expect(await waitForProcessExit(record.app, 10_000)).toBe(true);

    const runtimeClaims = readClaimSet(linuxRuntimeClaim(root));
    expect(runtimeClaims.unresolved.length).toBeGreaterThan(0);
    await expect(stopLinuxApp(root)).rejects.toThrow(/cannot be released/i);
    const reclaimed = await reclaimProject(root, { operation: ctx });
    expect(reclaimed.keptEntry).toBe(true);
    expect(existsSync(workspaceDir(root))).toBe(true);
  },
  60_000,
);

test('CLI linux --plan --json does not cross sibling Git repository boundaries even when parent has package.json or .stim.json', () => {
  const parent = join(dir, 'sibling-git-parent');
  const emptyCheckout = join(parent, 'empty');
  const emptyNested = join(emptyCheckout, 'nested');
  const vendorSrc = join(parent, 'vendor', 'src');
  mkdirSync(join(emptyCheckout, '.git'), { recursive: true });
  mkdirSync(emptyNested, { recursive: true });
  mkdirSync(join(parent, 'vendor', '.git'), { recursive: true });
  mkdirSync(vendorSrc, { recursive: true });
  writeFileSync(join(parent, 'meson.build'), "project('parent-meson', 'c')\nsubdir('vendor/src')\n");
  writeFileSync(join(vendorSrc, 'meson.build'), "executable('child', 'main.c')\n");

  const runPlan = (cwd: string) =>
    spawnSync(process.execPath, [CLI_ENTRY, 'linux', '--plan', '--json'], {
      cwd,
      env: { ...process.env, STIM_HOME: stimHome },
      encoding: 'utf8',
    });

  for (const result of [runPlan(emptyCheckout), runPlan(emptyNested)]) {
    expect(result.status).not.toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, error: { code: 'STIM_NO_PROJECT' } });
  }

  writeFileSync(join(parent, 'meson.build'), "project('parent-meson', 'c')\nexecutable('parent', 'main.c')\n");
  writeFileSync(join(parent, 'package.json'), JSON.stringify({ name: 'parent', private: true }));
  for (const result of [runPlan(emptyCheckout), runPlan(emptyNested)]) {
    expect(result.status).not.toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, error: { code: 'STIM_NO_PROJECT' } });
  }

  writeFileSync(
    join(parent, '.stim.json'),
    JSON.stringify({
      linux: {
        buildCommand: 'echo parent-build',
        executable: 'build/debug/parent',
      },
    }),
  );
  for (const result of [runPlan(emptyCheckout), runPlan(emptyNested)]) {
    expect(result.status).not.toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, error: { code: 'STIM_NO_PROJECT' } });
  }

  rmSync(join(parent, 'package.json'), { force: true });
  const stimOnlyResult = runPlan(emptyCheckout);
  expect(stimOnlyResult.status).not.toBe(0);
  expect(JSON.parse(stimOnlyResult.stdout)).toMatchObject({ ok: false, error: { code: 'STIM_NO_PROJECT' } });
});

test.skipIf(process.platform === 'win32')(
  'POSIX supervisor drains same-group background helper on normal leader exit and releases runtime claim',
  async () => {
    ensureWorkspaceStorage(root);
    const appDir = join(linuxDir(root), 'app');
    mkdirSync(appDir, { recursive: true });
    const helperPidFile = join(dir, 'posix-helper.pid');
    const leaderScript = join(root, 'leader-exit.mjs');
    writeFileSync(
      leaderScript,
      `import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const helper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { stdio: 'ignore' });
writeFileSync(${JSON.stringify(helperPidFile)}, String(helper.pid));
helper.unref();
setTimeout(() => process.exit(0), 500);
`,
    );

    const launchId = 'launch-posix-drain';
    await writeWorkspaceStateAsync(root, {
      linux: {
        launchId,
        arguments: [leaderScript],
        product: 'LeaderExitApp',
        appDir,
        executable: process.execPath,
        build: {
          state: 'ok',
          startedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
          configuration: 'Debug',
          builtOn: 'local',
        },
        supervisor: linuxProcess(process.pid),
      },
    });

    const supervisor = spawn(process.execPath, [LINUX_RUN_ENTRY, root, launchId], {
      cwd: root,
      detached: true,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: { ...process.env, STIM_HOME: stimHome, STIM_BACKGROUND_LAUNCH: '1' },
    });
    const supervisorExited = new Promise<number | null>((resolve) => supervisor.once('exit', (code) => resolve(code)));
    try {
      const registered = await waitForLinuxRegistration(root, launchId, supervisor, Date.now() + 15_000);
      expect(registered?.app?.pid).toBeGreaterThan(0);

      const exitCode = await supervisorExited;
      expect(exitCode).toBe(0);
      expect(existsSync(helperPidFile)).toBe(true);
      const helperPid = Number(readFileSync(helperPidFile, 'utf8').trim());
      expect(helperPid).toBeGreaterThan(0);
      let helperAlive = true;
      try {
        process.kill(helperPid, 0);
      } catch {
        helperAlive = false;
      }
      expect(helperAlive).toBe(false);

      const claims = readClaimSet(linuxRuntimeClaim(root));
      expect(claims.unresolved).toEqual([]);
      expect(claims.live).toEqual([]);
      expect(readLinuxRecord(root)?.app).toBeUndefined();
      expect(readLinuxRecord(root)?.supervisor).toBeUndefined();
      await expect(stopLinuxApp(root)).resolves.toBe(true);
    } finally {
      if (supervisor.exitCode === null) {
        try {
          supervisor.kill('SIGKILL');
        } catch {}
      }
      if (existsSync(helperPidFile)) {
        const helperPid = Number(readFileSync(helperPidFile, 'utf8').trim());
        if (Number.isInteger(helperPid) && helperPid > 1) {
          try {
            process.kill(helperPid, 'SIGKILL');
          } catch {}
        }
      }
    }
  },
  30_000,
);

test.skipIf(process.platform === 'win32')(
  'POSIX supervisor drains same-group child with inherited stdio promptly after leader exits and preserves final logs',
  async () => {
    ensureWorkspaceStorage(root);
    const appDir = join(linuxDir(root), 'app');
    mkdirSync(appDir, { recursive: true });
    const helperPidFile = join(dir, 'inherited-stdio-helper.pid');
    const leaderScript = join(root, 'leader-inherited-stdio.mjs');
    writeFileSync(
      leaderScript,
      `import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const helper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'inherit' });
writeFileSync(${JSON.stringify(helperPidFile)}, String(helper.pid));
helper.unref();
console.log('leader-final-stdout');
console.error('leader-final-stderr');
setTimeout(() => process.exit(0), 200);
`,
    );

    const launchId = 'launch-posix-inherited-stdio';
    await writeWorkspaceStateAsync(root, {
      linux: {
        launchId,
        arguments: [leaderScript],
        product: 'InheritedStdioApp',
        appDir,
        executable: process.execPath,
        build: {
          state: 'ok',
          startedAt: new Date().toISOString(),
          finishedAt: new Date().toISOString(),
          configuration: 'Debug',
          builtOn: 'local',
        },
        supervisor: linuxProcess(process.pid),
      },
    });

    const supervisor = spawn(process.execPath, [LINUX_RUN_ENTRY, root, launchId], {
      cwd: root,
      detached: true,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: { ...process.env, STIM_HOME: stimHome, STIM_BACKGROUND_LAUNCH: '1' },
    });
    const supervisorExited = new Promise<number | null>((resolve) => supervisor.once('exit', (code) => resolve(code)));
    try {
      const registered = await waitForLinuxRegistration(root, launchId, supervisor, Date.now() + 15_000);
      expect(registered?.app?.pid).toBeGreaterThan(0);

      const waitStart = Date.now();
      const exitCode = await supervisorExited;
      const elapsedMs = Date.now() - waitStart;
      expect(exitCode).toBe(0);
      expect(elapsedMs).toBeLessThan(5000);

      expect(existsSync(helperPidFile)).toBe(true);
      const helperPid = Number(readFileSync(helperPidFile, 'utf8').trim());
      expect(helperPid).toBeGreaterThan(0);
      let helperAlive = true;
      try {
        process.kill(helperPid, 0);
      } catch {
        helperAlive = false;
      }
      expect(helperAlive).toBe(false);
      if (!registered?.app) throw new Error('expected registered app record');
      expect(processGroupAlive(registered.app.pid)).toBe(false);

      const claims = readClaimSet(linuxRuntimeClaim(root));
      expect(claims.unresolved).toEqual([]);
      expect(claims.live).toEqual([]);
      expect(readLinuxRecord(root)?.app).toBeUndefined();
      expect(readLinuxRecord(root)?.supervisor).toBeUndefined();

      const ndjsonText = readFileSync(linuxLogFile(root), 'utf8');
      expect(ndjsonText).toContain('leader-final-stdout');
      expect(ndjsonText).toContain('leader-final-stderr');
      expect(ndjsonText).toContain('Exited InheritedStdioApp (0).');
    } finally {
      if (supervisor.exitCode === null) {
        try {
          supervisor.kill('SIGKILL');
        } catch {}
      }
      if (existsSync(helperPidFile)) {
        const helperPid = Number(readFileSync(helperPidFile, 'utf8').trim());
        if (Number.isInteger(helperPid) && helperPid > 1) {
          try {
            process.kill(helperPid, 'SIGKILL');
          } catch {}
        }
      }
    }
  },
  20_000,
);

test.skipIf(process.platform !== 'linux')(
  'normal app exit leaving a same-group background helper drains cleanly and allows subsequent relaunch',
  async () => {
    const helperPidFile = join(dir, 'relaunch-helper.pid');
    const buildScript = join(root, 'relaunch-build.mjs');
    const leaderScript = join(root, 'relaunch-leader.mjs');
    writeFileSync(
      leaderScript,
      `import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const helper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { stdio: 'ignore' });
writeFileSync(${JSON.stringify(helperPidFile)}, String(helper.pid));
helper.unref();
setTimeout(() => process.exit(0), 500);
`,
    );
    writeFileSync(
      buildScript,
      `import { chmodSync, copyFileSync, mkdirSync } from 'node:fs';
mkdirSync(${JSON.stringify(join(root, 'out'))}, { recursive: true });
copyFileSync(process.execPath, ${JSON.stringify(join(root, 'out', 'RelaunchLinuxApp'))});
chmodSync(${JSON.stringify(join(root, 'out', 'RelaunchLinuxApp'))}, 0o755);
`,
    );
    writeFileSync(
      join(root, '.stim.json'),
      JSON.stringify({
        linux: {
          product: 'RelaunchLinuxApp',
          buildCommand: `"${process.execPath}" "${buildScript}"`,
          executable: 'out/RelaunchLinuxApp',
          arguments: [leaderScript],
        },
      }),
    );

    const ctx = testContext({ cwd: root, env: { ...process.env, STIM_HOME: stimHome } });
    const first = await runLinux(ctx, root, () => {});
    expect(first.supervisor).toBeDefined();
    expect(first.app).toBeDefined();
    if (!first.supervisor || !first.app) throw new Error('expected supervisor and app records');

    expect(await waitForProcessExit(first.supervisor, 15_000)).toBe(true);
    expect(existsSync(helperPidFile)).toBe(true);
    const helperPid = Number(readFileSync(helperPidFile, 'utf8').trim());
    let helperAlive = true;
    try {
      process.kill(helperPid, 0);
    } catch {
      helperAlive = false;
    }
    expect(helperAlive).toBe(false);
    expect(processGroupAlive(first.app.pid)).toBe(false);

    const claims = readClaimSet(linuxRuntimeClaim(root));
    expect(claims.unresolved).toEqual([]);
    expect(claims.live).toEqual([]);

    const second = await runLinux(ctx, root, () => {});
    expect(second.build.state).toBe('ok');
    expect(second.app?.pid).toBeGreaterThan(0);
    expect(second.launchId).not.toBe(first.launchId);
    await stopLinuxApp(root);
  },
  60_000,
);
