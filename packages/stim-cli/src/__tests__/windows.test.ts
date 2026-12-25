import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseWindowsRecord, readBuildLedger, type WindowsAppRecord } from '@stim-cli/core/state';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { runWindows } from '../commands/windows.ts';
import { reclaimProject } from '../devices/reclaim.ts';
import { buildLedgerRecord } from '../engine/build-ledger.ts';
import { parseActiveBuild, recordFinishedBuild, startBuildProgress } from '../engine/build-progress.ts';
import { decideStopAction } from '../engine/native-run.ts';
import {
  detectWindowsProject,
  resolveWindowsAppPlan,
  resolveWindowsConfiguration,
  stageWindowsApp,
} from '../integrations/windows-project.ts';
import { releaseClaim, tryAcquireClaim } from '../ownership-claim.ts';
import { planWindows } from '../windows/plan.ts';
import { windowsRuntimeClaim } from '../windows/state.ts';
import { ensureWorkspaceStorage, workspaceDir } from '../workspace/paths.ts';
import { findProjectRoot } from '../workspace/project.ts';
import { readWorkspaceState } from '../workspace/workspace-state.ts';
import { testContext } from './_context.ts';

let dir: string;
let root: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'stim-windows-')));
  root = join(dir, 'repo');
  mkdirSync(root, { recursive: true });
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe('parseWindowsRecord', () => {
  test('round-trips a valid record and rejects malformed fields', () => {
    const valid: WindowsAppRecord = {
      launchId: 'launch-1',
      arguments: ['--dev'],
      product: 'ProjectC',
      appDir: 'C:\\stim\\windows\\app',
      executable: 'C:\\stim\\windows\\app\\ProjectC.exe',
      build: {
        state: 'ok',
        startedAt: '2026-12-12T00:00:00.000Z',
        configuration: 'Release',
        builtOn: 'local',
      },
      supervisor: { pid: 100, processToken: 'tok-sup' },
      app: { pid: 200, processToken: 'tok-app' },
    };
    expect(parseWindowsRecord(valid)).toEqual(valid);
    expect(parseWindowsRecord({ ...valid, build: { ...valid.build, state: 'invalid' } })).toBeNull();
    expect(parseWindowsRecord({ ...valid, app: { pid: -1, processToken: 'x' } })).toBeNull();
    expect(
      parseWindowsRecord({
        ...valid,
        host: { machine: 'winbox', session: 's1', appSlot: 0, appAttempt: 'a1' },
      }),
    ).toBeNull();
  });
});

test('a .NET project one folder down is found in a checkout, also under Documents, but not from the home folder', () => {
  vi.stubEnv('HOME', dir);
  vi.stubEnv('USERPROFILE', dir);
  const documents = join(dir, 'Documents', 'repo');
  for (const parent of [dir, root, documents]) {
    mkdirSync(join(parent, 'App'), { recursive: true });
    writeFileSync(join(parent, 'App', 'App.csproj'), '<OutputType>Exe</OutputType>');
  }
  expect([dir, root, documents].map((parent) => detectWindowsProject(parent, {}))).toEqual([false, true, true]);
});

test.skipIf(process.platform !== 'darwin')('the iCloud Drive folder is not opened from ~/Library', () => {
  vi.stubEnv('HOME', dir);
  const library = join(dir, 'Library');
  mkdirSync(join(library, 'Mobile Documents'), { recursive: true });
  writeFileSync(join(library, 'Mobile Documents', 'App.csproj'), '<OutputType>Exe</OutputType>');
  expect(detectWindowsProject(library, {})).toBe(false);
});

describe('resolveWindowsAppPlan', () => {
  test('detects .csproj WinExe projects with Debug and Release configurations', () => {
    const appDir = join(root, 'ProjectC');
    mkdirSync(appDir, { recursive: true });
    const csproj = join(appDir, 'ProjectC.csproj');
    writeFileSync(
      csproj,
      `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <OutputType>WinExe</OutputType>
    <TargetFramework>net9.0-windows10.0.19041.0</TargetFramework>
    <AssemblyName>ProjectCDesktop</AssemblyName>
  </PropertyGroup>
</Project>
`,
    );

    expect(detectWindowsProject(root, {})).toBe(true);
    expect(findProjectRoot(root)).toBe(root);
    const debugPlan = resolveWindowsAppPlan(root, {}, resolveWindowsConfiguration(undefined));
    expect(debugPlan).toEqual({
      product: 'ProjectCDesktop',
      configuration: 'debug',
      buildCommand: ['dotnet', 'build', csproj, '-c', 'Debug'],
      executable: join(appDir, 'bin', 'Debug', 'net9.0-windows10.0.19041.0', 'ProjectCDesktop.exe'),
      arguments: [],
      kind: 'dotnet',
    });

    const releasePlan = resolveWindowsAppPlan(root, {}, resolveWindowsConfiguration('Release'));
    expect(releasePlan.buildCommand).toEqual(['dotnet', 'build', csproj, '-c', 'Release']);
    expect(releasePlan.executable).toBe(
      join(appDir, 'bin', 'Release', 'net9.0-windows10.0.19041.0', 'ProjectCDesktop.exe'),
    );
  });

  test('detects Cargo binary projects when no .csproj is present', () => {
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'Cargo.toml'), `[package]\nname = "anvil-win"\nversion = "0.1.0"\n`);
    writeFileSync(join(root, 'src', 'main.rs'), 'fn main() {}\n');

    expect(detectWindowsProject(root, {})).toBe(true);
    expect(findProjectRoot(root)).toBe(root);
    const plan = resolveWindowsAppPlan(root, {}, 'release');
    expect(plan).toEqual({
      product: 'anvil-win',
      configuration: 'release',
      buildCommand: ['cargo', 'build', '--target-dir', join(root, 'target'), '--release'],
      executable: join(root, 'target', 'release', 'anvil-win.exe'),
      arguments: [],
      kind: 'cargo',
    });
  });

  test('resolves single explicitly named Cargo [[bin]] and rejects ambiguous multi-bin packages', () => {
    writeFileSync(
      join(root, 'Cargo.toml'),
      `[package]
name = "desktop-suite"
version = "0.1.0"

[[bin]]
name = "viewer"
path = "src/viewer.rs"
`,
    );
    expect(detectWindowsProject(root, {})).toBe(true);
    expect(findProjectRoot(root)).toBe(root);
    const singlePlan = resolveWindowsAppPlan(root, {}, 'debug');
    expect(singlePlan).toEqual({
      product: 'viewer',
      configuration: 'debug',
      buildCommand: ['cargo', 'build', '--target-dir', join(root, 'target'), '--bin', 'viewer'],
      executable: join(root, 'target', 'debug', 'viewer.exe'),
      arguments: [],
      kind: 'cargo',
    });

    writeFileSync(
      join(root, 'Cargo.toml'),
      `[package]
name = "desktop-suite"
version = "0.1.0"

[[bin]]
name = "viewer"
path = "src/viewer.rs"

[[bin]]
name = "helper"
path = "src/helper.rs"
`,
    );
    expect(() => resolveWindowsAppPlan(root, {}, 'debug')).toThrow(/multiple binary targets.*helper.*viewer/i);

    writeFileSync(
      join(root, 'Cargo.toml'),
      `[package]
name = "desktop-suite"
version = "0.1.0"
default-run = "viewer"

[[bin]]
name = "viewer"
path = "src/viewer.rs"

[[bin]]
name = "helper"
path = "src/helper.rs"
`,
    );
    const defaultRunPlan = resolveWindowsAppPlan(root, {}, 'release');
    expect(defaultRunPlan.product).toBe('viewer');
    expect(defaultRunPlan.executable).toBe(join(root, 'target', 'release', 'viewer.exe'));
    expect(defaultRunPlan.buildCommand).toEqual([
      'cargo',
      'build',
      '--target-dir',
      join(root, 'target'),
      '--release',
      '--bin',
      'viewer',
    ]);
  });

  test('pins Cargo workspace member builds to member target dir so staging finds output inside project root', () => {
    const wsRoot = join(dir, 'rust-ws');
    const member = join(wsRoot, 'desktop');
    mkdirSync(join(member, 'src'), { recursive: true });
    writeFileSync(join(wsRoot, 'Cargo.toml'), `[workspace]\nmembers = ["desktop"]\n`);
    writeFileSync(join(member, 'Cargo.toml'), `[package]\nname = "desktop"\nversion = "0.1.0"\n`);
    writeFileSync(join(member, 'src', 'main.rs'), 'fn main() {}\n');

    expect(findProjectRoot(member)).toBe(member);
    const plan = resolveWindowsAppPlan(member, {}, 'debug');
    expect(plan.buildCommand).toEqual(['cargo', 'build', '--target-dir', join(member, 'target')]);
    expect(plan.executable).toBe(join(member, 'target', 'debug', 'desktop.exe'));

    const customTargetPlan = resolveWindowsAppPlan(
      member,
      { windows: { executable: 'out/debug/desktop.exe' } },
      'debug',
    );
    expect(customTargetPlan.buildCommand).toEqual(['cargo', 'build']);
    expect(customTargetPlan.executable).toBe(join(member, 'out', 'debug', 'desktop.exe'));

    const nestedTargetPlan = resolveWindowsAppPlan(
      member,
      { windows: { executable: 'target/desktop/debug/desktop.exe' } },
      'debug',
    );
    expect(nestedTargetPlan.buildCommand).toEqual(['cargo', 'build']);
    expect(nestedTargetPlan.executable).toBe(join(member, 'target', 'desktop', 'debug', 'desktop.exe'));

    const mixedCaseLocalOverride = resolveWindowsAppPlan(
      member,
      { windows: { executable: 'target/Debug/desktop.exe' } },
      'debug',
    );
    expect(mixedCaseLocalOverride.buildCommand).toEqual(['cargo', 'build', '--target-dir', join(member, 'target')]);

    const localTargetOverride = resolveWindowsAppPlan(
      member,
      { windows: { executable: 'target/release/desktop.exe' } },
      'release',
    );
    expect(localTargetOverride.buildCommand).toEqual([
      'cargo',
      'build',
      '--target-dir',
      join(member, 'target'),
      '--release',
    ]);
  });

  test('rejects escaping symlink directory during planning', () => {
    const outsideDir = join(dir, 'outside-dir');
    mkdirSync(outsideDir, { recursive: true });
    symlinkSync(outsideDir, join(root, 'linked-out'));
    expect(() =>
      resolveWindowsAppPlan(
        root,
        { windows: { buildCommand: 'dotnet build', executable: 'linked-out/App.exe' } },
        'debug',
      ),
    ).toThrow(/resolves outside the project root/);
  });

  test('discovers standalone .stim.json Windows projects via findProjectRoot', () => {
    writeFileSync(
      join(root, '.stim.json'),
      JSON.stringify({
        windows: {
          buildCommand: 'dotnet build -c Debug',
          executable: 'bin/Debug/Standalone.exe',
        },
      }),
    );
    const nested = join(root, 'src', 'views');
    mkdirSync(nested, { recursive: true });
    expect(findProjectRoot(root)).toBe(root);
    expect(findProjectRoot(nested)).toBe(root);
  });

  test('does not discover a sibling git repository WinExe from a library checkout and preserves nested csproj when only windows.executable is set', () => {
    const parent = join(dir, 'repos');
    const libRepo = join(parent, 'lib-repo');
    const viewerRepo = join(parent, 'viewer-repo');
    mkdirSync(join(libRepo, '.git'), { recursive: true });
    mkdirSync(join(viewerRepo, '.git'), { recursive: true });
    writeFileSync(
      join(libRepo, 'Library.csproj'),
      `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Library</OutputType><TargetFramework>net9.0</TargetFramework></PropertyGroup></Project>\n`,
    );
    writeFileSync(
      join(viewerRepo, 'Viewer.csproj'),
      `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>WinExe</OutputType><TargetFramework>net9.0-windows</TargetFramework></PropertyGroup></Project>\n`,
    );
    expect(findProjectRoot(libRepo)).toBeNull();
    expect(findProjectRoot(viewerRepo)).toBe(viewerRepo);

    const nestedRoot = join(dir, 'nested-app');
    const nestedProjectDir = join(nestedRoot, 'Viewer');
    mkdirSync(nestedProjectDir, { recursive: true });
    const nestedCsproj = join(nestedProjectDir, 'Viewer.csproj');
    writeFileSync(
      nestedCsproj,
      `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>WinExe</OutputType><TargetFramework>net9.0-windows</TargetFramework></PropertyGroup></Project>\n`,
    );
    expect(findProjectRoot(nestedRoot)).toBe(nestedRoot);
    const overridden = resolveWindowsAppPlan(
      nestedRoot,
      { windows: { executable: 'Viewer/bin/Debug/net9.0-windows/Viewer.exe' } },
      'debug',
    );
    expect(overridden.buildCommand).toEqual(['dotnet', 'build', nestedCsproj, '-c', 'Debug']);

    const helperDir = join(nestedRoot, 'Helper');
    mkdirSync(helperDir, { recursive: true });
    writeFileSync(
      join(helperDir, 'Helper.csproj'),
      `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType><TargetFramework>net9.0-windows</TargetFramework></PropertyGroup></Project>\n`,
    );
    const twoProjectOverridden = resolveWindowsAppPlan(
      nestedRoot,
      { windows: { executable: 'Viewer/bin/Release/net9.0-windows/Viewer.exe' } },
      'release',
    );
    expect(twoProjectOverridden.buildCommand).toEqual(['dotnet', 'build', nestedCsproj, '-c', 'Release']);
    expect(() =>
      resolveWindowsAppPlan(
        nestedRoot,
        { windows: { executable: 'Viewer/bin/Release/net9.0-windows/Helper.exe' } },
        'release',
      ),
    ).toThrow(/Multiple Windows \.NET executable projects/);
    expect(() => resolveWindowsAppPlan(nestedRoot, {}, 'debug')).toThrow(/Multiple Windows \.NET executable projects/);

    const sharedOutRoot = join(dir, 'shared-artifacts-app');
    const sharedViewerDir = join(sharedOutRoot, 'Viewer');
    mkdirSync(sharedViewerDir, { recursive: true });
    writeFileSync(
      join(sharedOutRoot, 'Helper.csproj'),
      `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType><TargetFramework>net9.0-windows</TargetFramework></PropertyGroup></Project>\n`,
    );
    const sharedViewerCsproj = join(sharedViewerDir, 'Viewer.csproj');
    writeFileSync(
      sharedViewerCsproj,
      `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>WinExe</OutputType><TargetFramework>net9.0-windows</TargetFramework></PropertyGroup></Project>\n`,
    );
    const sharedArtifactsPlan = resolveWindowsAppPlan(
      sharedOutRoot,
      { windows: { executable: 'artifacts/bin/Viewer/release/Viewer.exe' } },
      'release',
    );
    expect(sharedArtifactsPlan.buildCommand).toEqual(['dotnet', 'build', sharedViewerCsproj, '-c', 'Release']);
  });

  test('honors explicit windows.* settings and rejects traversal or invalid quotes', () => {
    const plan = resolveWindowsAppPlan(
      root,
      {
        windows: {
          product: 'CustomApp',
          buildCommand: 'dotnet build "apps/My App.csproj" -c Release',
          executable: 'apps/bin/Release/CustomApp.exe',
          arguments: ['--mode', 'dev'],
        },
      },
      'release',
    );
    expect(plan.product).toBe('CustomApp');
    expect(plan.buildCommand).toEqual(['dotnet', 'build', 'apps/My App.csproj', '-c', 'Release']);
    expect(plan.executable).toBe(join(root, 'apps', 'bin', 'Release', 'CustomApp.exe'));
    expect(plan.arguments).toEqual(['--mode', 'dev']);

    expect(() =>
      resolveWindowsAppPlan(root, { windows: { buildCommand: 'dotnet build', executable: '../escape.exe' } }, 'debug'),
    ).toThrow(/inside the project root/);

    expect(() =>
      resolveWindowsAppPlan(
        root,
        { windows: { buildCommand: 'dotnet build "unterminated', executable: 'bin/app.exe' } },
        'debug',
      ),
    ).toThrow(/unterminated quote/);

    const badCsproj = join(root, 'Escape.csproj');
    writeFileSync(
      badCsproj,
      `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <OutputType>WinExe</OutputType>
    <TargetFramework>net9.0-windows</TargetFramework>
    <AssemblyName>../../../../escape</AssemblyName>
  </PropertyGroup>
</Project>
`,
    );
    expect(() => resolveWindowsAppPlan(root, {}, 'debug')).toThrow(/inside the project root/);
    rmSync(badCsproj);

    expect(detectWindowsProject(join(dir, 'does-not-exist'), {})).toBe(false);
    expect(() => resolveWindowsAppPlan(root, {}, 'debug')).toThrow(/No Windows desktop app detected/);
  });
});

describe('stageWindowsApp', () => {
  test('copies executable, sibling DLLs, runtimeconfig, and Assets into destination directory', () => {
    const outDir = join(root, 'out');
    mkdirSync(join(outDir, 'Assets'), { recursive: true });
    const exe = join(outDir, 'Demo.exe');
    writeFileSync(exe, 'MZ-fake-exe');
    writeFileSync(join(outDir, 'project_c_ffi.dll'), 'MZ-fake-dll');
    writeFileSync(join(outDir, 'Demo.runtimeconfig.json'), '{}');
    writeFileSync(join(outDir, 'Assets', 'icon.png'), 'png');
    writeFileSync(join(outDir, 'ignored.txt'), 'skip');

    const destDir = join(dir, 'staged', 'app');
    const staged = stageWindowsApp(root, exe, destDir);

    expect(staged).toBe(join(destDir, 'Demo.exe'));
    expect(readFileSync(staged, 'utf8')).toBe('MZ-fake-exe');
    expect(readFileSync(join(destDir, 'project_c_ffi.dll'), 'utf8')).toBe('MZ-fake-dll');
    expect(existsSync(join(destDir, 'Demo.runtimeconfig.json'))).toBe(true);
    expect(existsSync(join(destDir, 'Assets', 'icon.png'))).toBe(true);
    expect(existsSync(join(destDir, 'ignored.txt'))).toBe(false);
  });

  test('refuses symlinks escaping the project root during staging', () => {
    const outside = join(dir, 'outside.dll');
    writeFileSync(outside, 'secret-outside');
    const outDir = join(root, 'out');
    mkdirSync(outDir, { recursive: true });
    const exe = join(outDir, 'Demo.exe');
    writeFileSync(exe, 'MZ-fake-exe');
    symlinkSync(outside, join(outDir, 'escape.dll'));

    const destDir = join(dir, 'staged', 'app');
    expect(() => stageWindowsApp(root, exe, destDir)).toThrow(/resolves outside the project root/);
  });
});

describe('planWindows and runWindows refusals', () => {
  test('planWindows resolves cross-platform plan and preserves mandatory remote-only builds', async () => {
    writeFileSync(
      join(root, '.stim.json'),
      JSON.stringify({
        windows: {
          product: 'ProjectC',
          buildCommand: 'dotnet build -c Debug',
          executable: 'bin/ProjectC.exe',
          arguments: ['--dev'],
        },
      }),
    );

    const ctx = testContext({ cwd: root });
    const planned = await planWindows(ctx, root, undefined, 'local', 'Debug');
    expect(planned).toEqual({
      platform: 'windows',
      product: 'ProjectC',
      configuration: 'Debug',
      buildMachine: 'local',
      buildCommand: ['dotnet', 'build', '-c', 'Debug'],
      executable: join(root, 'bin', 'ProjectC.exe'),
      arguments: ['--dev'],
      remote: null,
    });

    await expect(planWindows(ctx, root, 'auto', 'remote-only', 'Debug')).resolves.toMatchObject({
      remote: 'auto',
      buildMachine: 'remote-only',
    });
    await expect(runWindows(ctx, root, () => {}, 'local', 'unlisted')).rejects.toMatchObject({
      code: 'STIM_OFFLOAD_REFUSED',
    });
    await expect(runWindows(ctx, root, () => {}, 'eas')).rejects.toThrow(/no eas backend/);
  });

  test.skipIf(process.platform === 'win32')('refuses local stim windows off Windows', async () => {
    writeFileSync(
      join(root, '.stim.json'),
      JSON.stringify({
        windows: {
          product: 'ProjectC',
          buildCommand: 'dotnet build -c Debug',
          executable: 'bin/ProjectC.exe',
        },
      }),
    );
    const ctx = testContext({ cwd: root });
    await expect(runWindows(ctx, root, () => {})).rejects.toThrow(/local runs require Windows/);
  });

  test('reclaimProject retains workspace when a Windows runtime claim is unresolved', async () => {
    const prevHome = process.env.STIM_HOME;
    const stimHome = join(dir, 'stim-home');
    mkdirSync(stimHome, { recursive: true });
    process.env.STIM_HOME = stimHome;
    try {
      const claimDir = join(windowsRuntimeClaim(root), 'exclusive');
      mkdirSync(claimDir, { recursive: true });
      writeFileSync(join(claimDir, 'claim-bad.json'), '{not-valid-json');

      const result = await reclaimProject(root);
      expect(result.keptEntry).toBe(true);
      expect(result.failedDevices.some((item) => item.name === 'Windows app')).toBe(true);
      expect(existsSync(workspaceDir(root))).toBe(true);
    } finally {
      if (prevHome === undefined) delete process.env.STIM_HOME;
      else process.env.STIM_HOME = prevHome;
    }
  });

  test('decideStopAction interrupts live Windows runs on workspace stop', () => {
    expect(
      decideStopAction({
        stopSlot: undefined,
        holder: { command: 'windows', platform: 'windows', slot: 'default' },
        ownerIdentity: 'same',
        deviceSlots: [],
      }),
    ).toEqual({ action: 'interrupt' });
    expect(
      decideStopAction({
        stopSlot: 's1',
        holder: { command: 'windows', platform: 'windows', slot: 'default' },
        ownerIdentity: 'same',
        deviceSlots: ['s1'],
      }),
    ).toEqual({ action: 'proceed' });
    expect(
      decideStopAction({
        stopSlot: undefined,
        holder: { command: 'windows', platform: 'windows', slot: 'default' },
        ownerIdentity: 'unknown',
        deviceSlots: [],
      }),
    ).toEqual({ action: 'refuse' });
  });

  test('build progress and ledger preserve windows platform and phase durations', () => {
    const prevHome = process.env.STIM_HOME;
    const stimHome = join(dir, 'stim-home');
    mkdirSync(stimHome, { recursive: true });
    process.env.STIM_HOME = stimHome;
    ensureWorkspaceStorage(root);
    const attempt = tryAcquireClaim({
      root: join(workspaceDir(root), 'native-run.lock'),
      mode: 'exclusive',
      label: 'native-run lock',
    });
    const claim = attempt.acquired;
    expect(claim).toBeTruthy();
    if (!claim) throw new Error('expected claim');
    try {
      let clock = Date.parse('2026-12-12T12:00:00.000Z');
      const progress = startBuildProgress({
        root,
        platform: 'windows',
        slot: 'default',
        claim,
        now: () => clock,
      });
      clock += 250;
      progress.step('compile');
      clock += 750;

      const active = parseActiveBuild(readWorkspaceState(root)?.activeBuild);
      expect(active?.platform).toBe('windows');
      expect(active?.phase).toBe('compile');

      recordFinishedBuild(
        root,
        {
          platform: 'windows',
          status: 'ok',
          configuration: 'Debug',
          fingerprint: null,
          cacheKey: null,
          cacheHit: false,
          cacheSkipped: true,
          durationMs: 1000,
          startedAt: '2026-12-12T12:00:00.000Z',
          buildMachine: 'local',
          builtOn: 'local',
        },
        { now: () => clock },
      );
      progress.clear();

      const ledger = readBuildLedger();
      expect(ledger).toHaveLength(1);
      expect(ledger[0]?.platform).toBe('windows');
      expect(ledger[0]?.outcome).toBe('succeeded');
      expect(ledger[0]?.phases.prepare).toBe(250);
      expect(ledger[0]?.phases.compile).toBe(750);
      expect(ledger[0]?.msg).toContain('windows build succeeded');

      const built = buildLedgerRecord({
        id: 'win-1',
        now: clock,
        root,
        workspace: 'repo',
        branch: 'main',
        version: '0.0.0',
        outcome: 'cancelled',
        record: {
          platform: 'windows',
          status: 'failed',
          errorCode: 'STIM_CANCELLED',
          configuration: 'Debug',
          durationMs: 400,
          startedAt: '2026-12-12T12:00:00.000Z',
          cacheSkipped: true,
        },
        extras: { message: 'Windows build cancelled.' },
        phases: { compile: 400 },
        phase: 'compile',
      });
      expect(built.platform).toBe('windows');
      expect(built.outcome).toBe('cancelled');
    } finally {
      if (attempt.acquired) releaseClaim(attempt.acquired);
      if (prevHome === undefined) delete process.env.STIM_HOME;
      else process.env.STIM_HOME = prevHome;
    }
  });
});
