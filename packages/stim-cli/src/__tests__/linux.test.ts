import { ChildProcess } from 'node:child_process';
import {
  chmodSync,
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
import { parseLinuxRecord, readBuildLedger, type LinuxAppRecord } from '@stim-cli/core/state';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { runLinux } from '../commands/linux.ts';
import { reclaimProject } from '../devices/reclaim.ts';
import { buildLedgerRecord } from '../engine/build-ledger.ts';
import { parseActiveBuild, recordFinishedBuild, startBuildProgress } from '../engine/build-progress.ts';
import { decideStopAction } from '../engine/native-run.ts';
import { getExecutor } from '../exec.ts';
import {
  detectLinuxProject,
  parseCargoJsonMessage,
  prepareCmakeFileApiQuery,
  resolveLinuxAppPlan,
  resolveLinuxConfiguration,
  stageLinuxApp,
  verifyCargoBuiltExecutable,
  verifyCmakeBuiltExecutable,
  verifyMesonBuiltExecutable,
} from '../integrations/linux-project.ts';
import { launchLinuxApp } from '../linux/launch.ts';
import { planLinux } from '../linux/plan.ts';
import { linuxRuntimeClaim } from '../linux/state.ts';
import { releaseClaim, tryAcquireClaim } from '../ownership-claim.ts';
import { ensureWorkspaceStorage, workspaceDir } from '../workspace/paths.ts';
import { findProjectRoot } from '../workspace/project.ts';
import { readWorkspaceState } from '../workspace/workspace-state.ts';
import { testContext } from './_context.ts';

let dir: string;
let root: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'stim-linux-')));
  root = join(dir, 'repo');
  mkdirSync(root, { recursive: true });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

test.for([
  { env: {}, missing: true },
  { env: { DISPLAY: ':7', XAUTHORITY: '/private/auth' }, missing: false },
  { env: { WAYLAND_DISPLAY: 'wayland-0' }, missing: false },
])('diagnoses a failed Linux launch with display environment $env', async ({ env, missing }, { onTestFinished }) => {
  vi.stubEnv('STIM_HOME', dir);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const child = new ChildProcess();
  const spawn = vi.spyOn(getExecutor(), 'spawn').mockReturnValue(child);
  onTestFinished(() => spawn.mockRestore());
  const launch = launchLinuxApp(testContext({ cwd: root, env }), root, {
    launchId: 'attempt',
    product: 'Viewer',
    executable: '/app/viewer',
    appDir: '/app',
    arguments: [],
    build: { state: 'ok', startedAt: '2026-12-12T00:00:00.000Z' },
  });
  child.emit('exit', 1);
  expect(spawn.mock.calls[0]?.[2]?.env).toMatchObject(env);
  await expect(launch).rejects.toThrow(
    missing ? /DISPLAY.*Xvfb.*systemctl --user/ : /^Linux app Viewer did not register(?!.*Xvfb)/,
  );
});

describe('parseLinuxRecord', () => {
  test('round-trips a valid record and rejects malformed fields', () => {
    const valid: LinuxAppRecord = {
      launchId: 'launch-1',
      arguments: ['--dev'],
      product: 'Anvilpass',
      appDir: '/tmp/stim/linux/app',
      executable: '/tmp/stim/linux/app/anvilpass',
      build: {
        state: 'ok',
        startedAt: '2026-12-12T00:00:00.000Z',
        configuration: 'Release',
        builtOn: 'local',
      },
      supervisor: { pid: 100, processToken: 'tok-sup' },
      app: { pid: 200, processToken: 'tok-app' },
    };
    expect(parseLinuxRecord(valid)).toEqual(valid);
    expect(parseLinuxRecord({ ...valid, build: { ...valid.build, state: 'invalid' } })).toBeNull();
    expect(parseLinuxRecord({ ...valid, app: { pid: -1, processToken: 'x' } })).toBeNull();
    expect(
      parseLinuxRecord({
        ...valid,
        host: { machine: 'linuxbox', session: 's1', appSlot: 0, appAttempt: 'a1' },
      }),
    ).toBeNull();
  });
});

describe('resolveLinuxAppPlan', () => {
  test('detects Cargo binary projects with Debug and Release configurations', () => {
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'Cargo.toml'), '[package]\nname = "anvil-linux"\nversion = "0.1.0"\n');
    writeFileSync(join(root, 'src', 'main.rs'), 'fn main() {}\n');

    expect(detectLinuxProject(root, {})).toBe(true);
    expect(findProjectRoot(root)).toBe(root);
    const debugPlan = resolveLinuxAppPlan(root, {}, resolveLinuxConfiguration(undefined));
    expect(debugPlan).toEqual({
      product: 'anvil-linux',
      configuration: 'debug',
      buildCommand: [
        'cargo',
        'build',
        '--target-dir',
        join(root, 'target'),
        '-p',
        'anvil-linux',
        '--bin',
        'anvil-linux',
      ],
      executable: join(root, 'target', 'debug', 'anvil-linux'),
      arguments: [],
      kind: 'cargo',
      cargoTarget: { packageName: 'anvil-linux', binaryName: 'anvil-linux' },
      containmentDir: join(root, 'target', 'debug'),
    });

    const releasePlan = resolveLinuxAppPlan(root, {}, resolveLinuxConfiguration('Release'));
    expect(releasePlan.buildCommand).toEqual([
      'cargo',
      'build',
      '--target-dir',
      join(root, 'target'),
      '--release',
      '-p',
      'anvil-linux',
      '--bin',
      'anvil-linux',
    ]);
    expect(releasePlan.executable).toBe(join(root, 'target', 'release', 'anvil-linux'));
  });

  test('resolves single explicitly named Cargo [[bin]], default-run, and rejects ambiguous multi-bin packages', () => {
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
    expect(detectLinuxProject(root, {})).toBe(true);
    const singlePlan = resolveLinuxAppPlan(root, {}, 'debug');
    expect(singlePlan).toEqual({
      product: 'viewer',
      configuration: 'debug',
      buildCommand: ['cargo', 'build', '--target-dir', join(root, 'target'), '-p', 'desktop-suite', '--bin', 'viewer'],
      executable: join(root, 'target', 'debug', 'viewer'),
      arguments: [],
      kind: 'cargo',
      cargoTarget: { packageName: 'desktop-suite', binaryName: 'viewer' },
      containmentDir: join(root, 'target', 'debug'),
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
    expect(() => resolveLinuxAppPlan(root, {}, 'debug')).toThrow(/multiple binary targets.*helper.*viewer/i);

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
    const defaultRunPlan = resolveLinuxAppPlan(root, {}, 'release');
    expect(defaultRunPlan.product).toBe('viewer');
    expect(defaultRunPlan.executable).toBe(join(root, 'target', 'release', 'viewer'));
    expect(defaultRunPlan.buildCommand).toEqual([
      'cargo',
      'build',
      '--target-dir',
      join(root, 'target'),
      '--release',
      '-p',
      'desktop-suite',
      '--bin',
      'viewer',
    ]);

    const explicitProductPlan = resolveLinuxAppPlan(root, { linux: { product: 'helper' } }, 'debug');
    expect(explicitProductPlan.product).toBe('helper');
    expect(explicitProductPlan.executable).toBe(join(root, 'target', 'debug', 'helper'));
    expect(explicitProductPlan.buildCommand).toEqual([
      'cargo',
      'build',
      '--target-dir',
      join(root, 'target'),
      '-p',
      'desktop-suite',
      '--bin',
      'helper',
    ]);
  });

  test('pins Cargo --target-dir for inferred workspace members and refuses linux.executable without linux.buildCommand', () => {
    const wsRoot = join(dir, 'rust-ws');
    const member = join(wsRoot, 'desktop');
    mkdirSync(join(member, 'src'), { recursive: true });
    writeFileSync(join(wsRoot, 'Cargo.toml'), '[workspace]\nmembers = ["desktop"]\n');
    writeFileSync(join(member, 'Cargo.toml'), '[package]\nname = "desktop"\nversion = "0.1.0"\n');
    writeFileSync(join(member, 'src', 'main.rs'), 'fn main() {}\n');

    expect(findProjectRoot(member)).toBe(member);
    const inferred = resolveLinuxAppPlan(member, {}, 'debug', {});
    expect(inferred.buildCommand).toEqual([
      'cargo',
      'build',
      '--target-dir',
      join(member, 'target'),
      '-p',
      'desktop',
      '--bin',
      'desktop',
    ]);
    expect(inferred.executable).toBe(join(member, 'target', 'debug', 'desktop'));

    expect(() => resolveLinuxAppPlan(member, { linux: { executable: 'target/debug/desktop' } }, 'debug', {})).toThrow(
      /linux\.executable requires linux\.buildCommand/i,
    );
  });

  test('honors Cargo .cargo/config precedence over .cargo/config.toml, quoted/array targets, and rejects unsupported target configs', () => {
    const singleCrate = join(dir, 'cargo-target-array-crate');
    mkdirSync(join(singleCrate, '.cargo'), { recursive: true });
    mkdirSync(join(singleCrate, 'src'), { recursive: true });
    writeFileSync(join(singleCrate, 'Cargo.toml'), '[package]\nname = "viewer"\nversion = "0.1.0"\n');
    writeFileSync(join(singleCrate, 'src', 'main.rs'), 'fn main() {}\n');

    writeFileSync(join(singleCrate, '.cargo', 'config.toml'), '[build]\njobs = 2\n');
    writeFileSync(join(singleCrate, '.cargo', 'config'), '[build]\n"target" = ["aarch64-apple-darwin"]\n');
    expect(resolveLinuxAppPlan(singleCrate, {}, 'debug', {}).executable).toBe(
      join(singleCrate, 'target', 'aarch64-apple-darwin', 'debug', 'viewer'),
    );

    rmSync(join(singleCrate, '.cargo', 'config'), { force: true });
    writeFileSync(
      join(singleCrate, '.cargo', 'config.toml'),
      '[build]\ntarget = [\n  "x86_64-unknown-linux-gnu",\n]\n',
    );
    expect(resolveLinuxAppPlan(singleCrate, {}, 'debug', {}).executable).toBe(
      join(singleCrate, 'target', 'x86_64-unknown-linux-gnu', 'debug', 'viewer'),
    );

    writeFileSync(join(singleCrate, '.cargo', 'config.toml'), '["build"]\n"target" = ["x86_64-unknown-linux-gnu"]\n');
    expect(resolveLinuxAppPlan(singleCrate, {}, 'debug', {}).executable).toBe(
      join(singleCrate, 'target', 'x86_64-unknown-linux-gnu', 'debug', 'viewer'),
    );

    writeFileSync(
      join(singleCrate, '.cargo', 'config.toml'),
      '[build]\ntarget = ["x86_64-unknown-linux-gnu", "aarch64-unknown-linux-gnu"]\n',
    );
    expect(() => resolveLinuxAppPlan(singleCrate, {}, 'debug', {})).toThrow(
      /multiple targets.*Set linux\.buildCommand and linux\.executable/i,
    );

    writeFileSync(join(singleCrate, '.cargo', 'config.toml'), '[build]\ntarget = 123\n');
    expect(() => resolveLinuxAppPlan(singleCrate, {}, 'debug', {})).toThrow(
      /unsupported or unparseable.*Set linux\.buildCommand and linux\.executable/i,
    );

    writeFileSync(join(singleCrate, '.cargo', 'config.toml'), '[build]\ntarget = []\n');
    expect(() => resolveLinuxAppPlan(singleCrate, {}, 'debug', {})).toThrow(
      /empty array.*Set linux\.buildCommand and linux\.executable/i,
    );

    rmSync(join(singleCrate, '.cargo'), { recursive: true, force: true });
    const cargoHome = join(dir, 'cargo-home');
    mkdirSync(cargoHome, { recursive: true });
    writeFileSync(join(cargoHome, 'config.toml'), '[build]\ntarget = "x86_64-unknown-linux-gnu"\n');
    writeFileSync(join(cargoHome, 'config'), '[build]\ntarget = "aarch64-unknown-linux-gnu"\n');
    expect(resolveLinuxAppPlan(singleCrate, {}, 'debug', { CARGO_HOME: cargoHome }).executable).toBe(
      join(singleCrate, 'target', 'aarch64-unknown-linux-gnu', 'debug', 'viewer'),
    );

    const rootMemberWs = join(dir, 'cargo-root-default-members');
    mkdirSync(join(rootMemberWs, 'src'), { recursive: true });
    mkdirSync(join(rootMemberWs, 'helper', 'src'), { recursive: true });
    writeFileSync(
      join(rootMemberWs, 'Cargo.toml'),
      `[package]
name = "viewer"
version = "0.1.0"

[workspace]
members = ["helper"]
default-members = ["helper"]
`,
    );
    writeFileSync(join(rootMemberWs, 'src', 'main.rs'), 'fn main() {}\n');
    writeFileSync(join(rootMemberWs, 'helper', 'Cargo.toml'), '[package]\nname = "helper"\nversion = "0.1.0"\n');
    writeFileSync(join(rootMemberWs, 'helper', 'src', 'main.rs'), 'fn main() {}\n');
    const rootMemberPlan = resolveLinuxAppPlan(rootMemberWs, {}, 'debug', {});
    expect(rootMemberPlan.buildCommand).toEqual([
      'cargo',
      'build',
      '--target-dir',
      join(rootMemberWs, 'target'),
      '-p',
      'viewer',
      '--bin',
      'viewer',
    ]);
  });

  test('verifies Cargo compiler-artifact JSON executable against the planned binary', () => {
    const crateRoot = join(dir, 'cargo-json-verify');
    mkdirSync(join(crateRoot, 'target', 'debug'), { recursive: true });
    mkdirSync(join(crateRoot, 'target', 'x86_64-unknown-linux-gnu', 'debug'), { recursive: true });
    const manifestPath = join(crateRoot, 'Cargo.toml');
    const plannedExe = join(crateRoot, 'target', 'debug', 'viewer');
    const otherExe = join(crateRoot, 'target', 'x86_64-unknown-linux-gnu', 'debug', 'viewer');
    writeFileSync(manifestPath, '[package]\nname = "viewer"\nversion = "0.1.0"\n');
    writeFileSync(plannedExe, 'bin-a');
    writeFileSync(otherExe, 'bin-b');

    expect(parseCargoJsonMessage('not json')).toBeNull();
    const okMsg = parseCargoJsonMessage(
      JSON.stringify({
        reason: 'compiler-artifact',
        manifest_path: manifestPath,
        target: { kind: ['bin'], name: 'viewer' },
        executable: plannedExe,
      }),
    );
    expect(okMsg).not.toBeNull();
    if (!okMsg) throw new Error('expected parsed Cargo message');

    expect(
      verifyCargoBuiltExecutable(crateRoot, { packageName: 'viewer', binaryName: 'viewer' }, plannedExe, [okMsg]),
    ).toBe(plannedExe);

    expect(() =>
      verifyCargoBuiltExecutable(crateRoot, { packageName: 'viewer', binaryName: 'viewer' }, plannedExe, []),
    ).toThrow(/did not emit an executable artifact/i);

    const mismatchedMsg = {
      reason: 'compiler-artifact',
      manifest_path: manifestPath,
      target: { kind: ['bin'], name: 'viewer' },
      executable: otherExe,
    };
    expect(() =>
      verifyCargoBuiltExecutable(crateRoot, { packageName: 'viewer', binaryName: 'viewer' }, plannedExe, [
        mismatchedMsg,
      ]),
    ).toThrow(/instead of the planned executable/i);

    expect(() =>
      verifyCargoBuiltExecutable(crateRoot, { packageName: 'viewer', binaryName: 'viewer' }, plannedExe, [
        okMsg,
        mismatchedMsg,
      ]),
    ).toThrow(/emitted multiple executable artifacts/i);
  });

  test('detects Meson GTK projects including subdir("src"), switches to --reconfigure on initialized build dirs, and rejects build-dir symlink escapes', () => {
    mkdirSync(join(root, 'src'), { recursive: true });
    mkdirSync(join(root, 'vendor-repo', '.git'), { recursive: true });
    writeFileSync(
      join(root, 'meson.build'),
      `project('gtk-notes', 'c')
subdir('src')
subdir('vendor-repo')
`,
    );
    writeFileSync(
      join(root, 'src', 'meson.build'),
      `executable(meson.project_name(), 'main.c', build_by_default: false)\n`,
    );
    writeFileSync(join(root, 'vendor-repo', 'meson.build'), `executable('ignored-vendor', 'main.c')\n`);

    expect(detectLinuxProject(root, {})).toBe(true);
    expect(findProjectRoot(root)).toBe(root);
    const plan = resolveLinuxAppPlan(root, {}, 'debug');
    expect(plan).toEqual({
      product: 'gtk-notes',
      configuration: 'debug',
      configureCommand: ['meson', 'setup', join(root, 'build', 'debug'), '--buildtype=debug'],
      buildCommand: ['meson', 'compile', '-C', join(root, 'build', 'debug'), 'src/gtk-notes'],
      executable: join(root, 'build', 'debug', 'src', 'gtk-notes'),
      arguments: [],
      kind: 'meson',
      containmentDir: join(root, 'build', 'debug'),
      buildTarget: 'gtk-notes',
    });

    mkdirSync(join(root, 'build', 'debug', 'meson-private'), { recursive: true });
    writeFileSync(join(root, 'build', 'debug', 'meson-private', 'coredata.dat'), 'coredata');
    expect(resolveLinuxAppPlan(root, {}, 'debug').configureCommand).toEqual([
      'meson',
      'setup',
      '--reconfigure',
      join(root, 'build', 'debug'),
      '--buildtype=debug',
    ]);

    mkdirSync(join(root, 'build', 'release'), { recursive: true });
    symlinkSync('../debug', join(root, 'build', 'release', 'src'));
    expect(() => resolveLinuxAppPlan(root, {}, 'release')).toThrow(
      /Meson Release executable resolves outside its configuration build directory/i,
    );

    expect(() => resolveLinuxAppPlan(root, { linux: { executable: 'build/debug/src/gtk-notes' } }, 'release')).toThrow(
      /linux\.executable requires linux\.buildCommand/i,
    );
  });

  test('detects CMake executable targets, resolves ${PROJECT_NAME}, and ignores IMPORTED/ALIAS targets', () => {
    writeFileSync(
      join(root, 'CMakeLists.txt'),
      `cmake_minimum_required(VERSION 3.22)
project(anvil-gtk C)
add_executable(external::tool IMPORTED)
add_executable(anvil::alias ALIAS anvil-gtk)
add_executable(\${PROJECT_NAME} src/main.c)
`,
    );
    expect(detectLinuxProject(root, {})).toBe(true);
    expect(findProjectRoot(root)).toBe(root);
    const plan = resolveLinuxAppPlan(root, {}, 'release');
    expect(plan).toEqual({
      product: 'anvil-gtk',
      configuration: 'release',
      configureCommand: ['cmake', '-S', root, '-B', join(root, 'build', 'release'), '-DCMAKE_BUILD_TYPE=Release'],
      buildCommand: ['cmake', '--build', join(root, 'build', 'release'), '--target', 'anvil-gtk'],
      executable: join(root, 'build', 'release', 'anvil-gtk'),
      arguments: [],
      kind: 'cmake',
      containmentDir: join(root, 'build', 'release'),
      buildTarget: 'anvil-gtk',
    });
  });

  test('honors CMake add_subdirectory binary_dir, refuses build-dir symlink escapes, and refuses executable-only overrides', () => {
    const cmakeRoot = join(dir, 'cmake-bindir');
    mkdirSync(join(cmakeRoot, 'src'), { recursive: true });
    writeFileSync(
      join(cmakeRoot, 'CMakeLists.txt'),
      `cmake_minimum_required(VERSION 3.22)
project(viewer-app C)
add_subdirectory(src bin)
`,
    );
    writeFileSync(join(cmakeRoot, 'src', 'CMakeLists.txt'), 'add_executable(viewer main.c)\n');

    const plan = resolveLinuxAppPlan(cmakeRoot, {}, 'debug');
    expect(plan.product).toBe('viewer');
    expect(plan.executable).toBe(join(cmakeRoot, 'build', 'debug', 'bin', 'viewer'));
    expect(plan.buildCommand).toEqual(['cmake', '--build', join(cmakeRoot, 'build', 'debug'), '--target', 'viewer']);

    mkdirSync(join(cmakeRoot, 'build', 'debug'), { recursive: true });
    mkdirSync(join(cmakeRoot, 'build', 'release'), { recursive: true });
    symlinkSync('../debug', join(cmakeRoot, 'build', 'release', 'bin'));
    expect(() => resolveLinuxAppPlan(cmakeRoot, {}, 'release')).toThrow(
      /CMake Release executable resolves outside its configuration build directory/i,
    );
    rmSync(join(cmakeRoot, 'build'), { recursive: true, force: true });

    writeFileSync(
      join(cmakeRoot, 'CMakeLists.txt'),
      `cmake_minimum_required(VERSION 3.22)
project(viewer-app C)
add_subdirectory(src bin EXCLUDE_FROM_ALL)
`,
    );
    const excludedBinPlan = resolveLinuxAppPlan(cmakeRoot, {}, 'debug');
    expect(excludedBinPlan.executable).toBe(join(cmakeRoot, 'build', 'debug', 'bin', 'viewer'));
    expect(excludedBinPlan.buildCommand).toEqual([
      'cmake',
      '--build',
      join(cmakeRoot, 'build', 'debug'),
      '--target',
      'viewer',
    ]);

    writeFileSync(
      join(cmakeRoot, 'CMakeLists.txt'),
      `cmake_minimum_required(VERSION 3.22)
project(viewer-app C)
add_subdirectory(src EXCLUDE_FROM_ALL)
`,
    );
    const excludedPlan = resolveLinuxAppPlan(cmakeRoot, {}, 'debug');
    expect(excludedPlan.executable).toBe(join(cmakeRoot, 'build', 'debug', 'src', 'viewer'));
    expect(excludedPlan.buildCommand).toEqual([
      'cmake',
      '--build',
      join(cmakeRoot, 'build', 'debug'),
      '--target',
      'viewer',
    ]);

    const dynamicRoot = join(dir, 'cmake-dynamic-target');
    mkdirSync(dynamicRoot, { recursive: true });
    writeFileSync(
      join(dynamicRoot, 'CMakeLists.txt'),
      `cmake_minimum_required(VERSION 3.22)
project(viewer-app C)
set(APP viewer)
add_executable(\${APP} EXCLUDE_FROM_ALL main.c)
`,
    );
    expect(() => resolveLinuxAppPlan(dynamicRoot, { linux: { executable: 'build/debug/viewer' } }, 'debug')).toThrow(
      /linux\.executable requires linux\.buildCommand/i,
    );

    writeFileSync(
      join(cmakeRoot, 'CMakeLists.txt'),
      `cmake_minimum_required(VERSION 3.22)
project(viewer-app C)
add_subdirectory(src \${CUSTOM_BIN_DIR})
`,
    );
    expect(() => resolveLinuxAppPlan(cmakeRoot, {}, 'debug')).toThrow(
      /unsupported add_subdirectory binary directory.*Set linux\.buildCommand and linux\.executable/i,
    );

    writeFileSync(
      join(cmakeRoot, 'CMakeLists.txt'),
      `cmake_minimum_required(VERSION 3.22)
project(viewer-app C)
add_subdirectory(src ../outside)
`,
    );
    expect(() => resolveLinuxAppPlan(cmakeRoot, {}, 'debug')).toThrow(
      /unsupported add_subdirectory binary directory.*Set linux\.buildCommand and linux\.executable/i,
    );
  });

  test('bounds Linux discovery to the caller Git checkout and skips nested intervening .git directories in Meson and CMake', () => {
    const parent = join(dir, 'git-boundary-parent');
    const emptyCheckout = join(parent, 'empty');
    const emptyNested = join(emptyCheckout, 'nested', 'dir');
    const vendorSrc = join(parent, 'vendor', 'src');
    mkdirSync(join(emptyCheckout, '.git'), { recursive: true });
    mkdirSync(emptyNested, { recursive: true });
    mkdirSync(join(parent, 'vendor', '.git'), { recursive: true });
    mkdirSync(vendorSrc, { recursive: true });

    writeFileSync(join(parent, 'meson.build'), "project('parent-meson', 'c')\nsubdir('vendor/src')\n");
    writeFileSync(join(vendorSrc, 'meson.build'), "executable('child', 'main.c')\n");
    expect(detectLinuxProject(parent, {})).toBe(false);
    expect(findProjectRoot(parent)).toBeNull();
    expect(findProjectRoot(emptyCheckout)).toBeNull();
    expect(findProjectRoot(emptyNested)).toBeNull();

    writeFileSync(join(parent, 'CMakeLists.txt'), 'project(parent-cmake C)\nadd_subdirectory(vendor/src bin)\n');
    writeFileSync(join(vendorSrc, 'CMakeLists.txt'), 'add_executable(child main.c)\n');
    expect(detectLinuxProject(parent, {})).toBe(false);
    expect(findProjectRoot(emptyCheckout)).toBeNull();

    writeFileSync(
      join(parent, 'meson.build'),
      "project('parent-meson', 'c')\nexecutable('parent-app', 'main.c')\nsubdir('vendor/src')\n",
    );
    expect(findProjectRoot(parent)).toBe(parent);
    expect(findProjectRoot(emptyCheckout)).toBeNull();
    expect(findProjectRoot(emptyNested)).toBeNull();

    const insideSub = join(parent, 'docs', 'sub');
    mkdirSync(insideSub, { recursive: true });
    expect(findProjectRoot(insideSub)).toBe(parent);

    writeFileSync(
      join(parent, '.stim.json'),
      JSON.stringify({ linux: { buildCommand: 'cargo build', executable: 'target/debug/parent-app' } }),
    );
    const worktreeChild = join(parent, 'wt');
    mkdirSync(worktreeChild, { recursive: true });
    writeFileSync(join(worktreeChild, '.git'), 'gitdir: /tmp/fake-gitdir\n');
    expect(findProjectRoot(worktreeChild)).toBeNull();
  });

  test('rejects escaping symlink directory during planning and honors explicit linux.* settings', () => {
    const outsideDir = join(dir, 'outside-dir');
    mkdirSync(outsideDir, { recursive: true });
    symlinkSync(outsideDir, join(root, 'linked-out'));
    expect(() =>
      resolveLinuxAppPlan(root, { linux: { buildCommand: 'cargo build', executable: 'linked-out/app' } }, 'debug'),
    ).toThrow(/resolves outside the project root/);

    const plan = resolveLinuxAppPlan(
      root,
      {
        linux: {
          product: 'CustomLinux',
          buildCommand: 'meson compile -C "build/my dir"',
          executable: 'build/my dir/custom-linux',
          arguments: ['--mode', 'dev'],
        },
      },
      'release',
    );
    expect(plan.product).toBe('CustomLinux');
    expect(plan.buildCommand).toEqual(['meson', 'compile', '-C', 'build/my dir']);
    expect(plan.executable).toBe(join(root, 'build', 'my dir', 'custom-linux'));
    expect(plan.arguments).toEqual(['--mode', 'dev']);

    expect(() =>
      resolveLinuxAppPlan(root, { linux: { buildCommand: 'cargo build', executable: '../escape' } }, 'debug'),
    ).toThrow(/inside the project root/);

    expect(() =>
      resolveLinuxAppPlan(
        root,
        { linux: { buildCommand: 'cargo build "unterminated', executable: 'out/app' } },
        'debug',
      ),
    ).toThrow(/unterminated quote/);

    expect(() => resolveLinuxAppPlan(root, { linux: { executable: 'out/app' } }, 'debug')).toThrow(
      /linux\.executable requires linux\.buildCommand/i,
    );

    expect(detectLinuxProject(join(dir, 'does-not-exist'), {})).toBe(false);
    expect(() => resolveLinuxAppPlan(root, {}, 'debug')).toThrow(/No Linux desktop app detected/);
  });

  test('discovers standalone .stim.json Linux projects via findProjectRoot', () => {
    writeFileSync(
      join(root, '.stim.json'),
      JSON.stringify({
        linux: {
          buildCommand: 'cargo build',
          executable: 'target/debug/standalone-linux',
        },
      }),
    );
    const nested = join(root, 'src', 'views');
    mkdirSync(nested, { recursive: true });
    expect(findProjectRoot(root)).toBe(root);
    expect(findProjectRoot(nested)).toBe(root);
  });
});

describe('stageLinuxApp', () => {
  test('copies executable, sibling .so libraries, .gresource, and assets while rejecting escaping symlinks', () => {
    const outDir = join(root, 'out');
    mkdirSync(join(outDir, 'assets'), { recursive: true });
    const exe = join(outDir, 'demo-linux');
    writeFileSync(exe, '#!/bin/sh\necho ok\n');
    chmodSync(exe, 0o755);
    writeFileSync(join(outDir, 'libanvil_ffi.so.1'), 'elf-so-1');
    symlinkSync(join(outDir, 'libanvil_ffi.so.1'), join(outDir, 'libanvil_ffi.so'));
    writeFileSync(join(outDir, 'demo.gresource'), 'gresource');
    writeFileSync(join(outDir, 'assets', 'icon.png'), 'png');
    writeFileSync(join(outDir, 'ignored.txt'), 'skip');

    const destDir = join(dir, 'staged', 'app');
    const staged = stageLinuxApp(root, exe, destDir);

    expect(staged).toBe(join(destDir, 'demo-linux'));
    expect(readFileSync(staged, 'utf8')).toBe('#!/bin/sh\necho ok\n');
    expect(readFileSync(join(destDir, 'libanvil_ffi.so'), 'utf8')).toBe('elf-so-1');
    expect(readFileSync(join(destDir, 'libanvil_ffi.so.1'), 'utf8')).toBe('elf-so-1');
    expect(existsSync(join(destDir, 'demo.gresource'))).toBe(true);
    expect(existsSync(join(destDir, 'assets', 'icon.png'))).toBe(true);
    expect(existsSync(join(destDir, 'ignored.txt'))).toBe(false);

    const outside = join(dir, 'outside.so');
    writeFileSync(outside, 'outside-secret');
    symlinkSync(outside, join(outDir, 'escape.so'));
    expect(() => stageLinuxApp(root, exe, destDir)).toThrow(/resolves outside the project root/);

    const debugDir = join(root, 'build', 'debug');
    const releaseDir = join(root, 'build', 'release');
    mkdirSync(debugDir, { recursive: true });
    mkdirSync(releaseDir, { recursive: true });
    const debugExe = join(debugDir, 'viewer');
    writeFileSync(debugExe, '#!/bin/sh\necho debug\n');
    chmodSync(debugExe, 0o755);
    symlinkSync('../debug', join(releaseDir, 'bin'));
    expect(() => stageLinuxApp(root, join(releaseDir, 'bin', 'viewer'), destDir, releaseDir)).toThrow(
      /resolves outside its configuration build directory/i,
    );
  });

  test('enforces configuration containment for sibling libraries and nested asset symlinks on inferred builds', () => {
    const debugDir = join(root, 'build', 'debug');
    const releaseDir = join(root, 'build', 'release');
    mkdirSync(join(debugDir, 'assets'), { recursive: true });
    mkdirSync(join(releaseDir, 'assets'), { recursive: true });

    const releaseExe = join(releaseDir, 'viewer');
    writeFileSync(releaseExe, '#!/bin/sh\necho release\n');
    chmodSync(releaseExe, 0o755);
    writeFileSync(join(debugDir, 'libdemo.so'), 'debug-so');
    writeFileSync(join(debugDir, 'assets', 'mode.dat'), 'debug-asset');

    const destDir = join(dir, 'staged', 'release-app');
    const linkedLib = join(releaseDir, 'libdemo.so');
    symlinkSync('../debug/libdemo.so', linkedLib);
    expect(() => stageLinuxApp(root, releaseExe, destDir, releaseDir)).toThrow(/resolves outside/i);

    rmSync(linkedLib);
    writeFileSync(linkedLib, 'release-so');
    const linkedAsset = join(releaseDir, 'assets', 'mode.dat');
    symlinkSync('../../debug/assets/mode.dat', linkedAsset);
    expect(() => stageLinuxApp(root, releaseExe, destDir, releaseDir)).toThrow(/resolves outside/i);

    rmSync(linkedAsset);
    writeFileSync(linkedAsset, 'release-asset');
    const staged = stageLinuxApp(root, releaseExe, destDir, releaseDir);
    expect(staged).toBe(join(destDir, 'viewer'));
    expect(readFileSync(join(destDir, 'libdemo.so'), 'utf8')).toBe('release-so');
    expect(readFileSync(join(destDir, 'assets', 'mode.dat'), 'utf8')).toBe('release-asset');
  });

  test('verifies CMake File API and Meson introspection artifacts against planned executable paths', () => {
    const cmakeBuild = join(root, 'build', 'debug');
    prepareCmakeFileApiQuery(cmakeBuild);
    expect(existsSync(join(cmakeBuild, '.cmake', 'api', 'v1', 'query', 'codemodel-v2'))).toBe(true);

    const replyDir = join(cmakeBuild, '.cmake', 'api', 'v1', 'reply');
    mkdirSync(replyDir, { recursive: true });
    writeFileSync(
      join(replyDir, 'index-2026-12-13.json'),
      JSON.stringify({ objects: [{ kind: 'codemodel', jsonFile: 'codemodel-v2.json' }] }),
    );
    writeFileSync(
      join(replyDir, 'codemodel-v2.json'),
      JSON.stringify({ configurations: [{ targets: [{ name: 'viewer', jsonFile: 'target-viewer.json' }] }] }),
    );
    writeFileSync(
      join(replyDir, 'target-viewer.json'),
      JSON.stringify({ name: 'viewer', type: 'EXECUTABLE', artifacts: [{ path: 'viewer-app' }] }),
    );
    expect(() => verifyCmakeBuiltExecutable(cmakeBuild, 'viewer', join(cmakeBuild, 'viewer'))).toThrow(
      /outputs "viewer-app" instead of planned "viewer"/,
    );
    expect(() => verifyCmakeBuiltExecutable(cmakeBuild, 'viewer', join(cmakeBuild, 'viewer-app'))).not.toThrow();

    const mesonBuild = join(root, 'build', 'release');
    mkdirSync(join(mesonBuild, 'meson-info'), { recursive: true });
    writeFileSync(
      join(mesonBuild, 'meson-info', 'intro-targets.json'),
      JSON.stringify([{ name: 'viewer', type: 'executable', filename: [join(mesonBuild, 'viewer-custom')] }]),
    );
    expect(() => verifyMesonBuiltExecutable(mesonBuild, 'viewer', join(mesonBuild, 'viewer'))).toThrow(
      /outputs "viewer-custom" instead of planned "viewer"/,
    );
    expect(() => verifyMesonBuiltExecutable(mesonBuild, 'viewer', join(mesonBuild, 'viewer-custom'))).not.toThrow();
  });
});

describe('planLinux and runLinux refusals', () => {
  test('planLinux resolves Linux placement settings, honors overrides and refuses unsupported backends', async () => {
    writeFileSync(
      join(root, '.stim.json'),
      JSON.stringify({
        linux: {
          product: 'Anvilpass',
          buildCommand: 'cargo build',
          executable: 'target/debug/anvilpass',
          arguments: ['--dev'],
        },
      }),
    );

    const ctx = testContext({ cwd: root });
    const planned = await planLinux(ctx, root, undefined, 'local', 'Debug');
    expect(planned).toEqual({
      platform: 'linux',
      product: 'Anvilpass',
      configuration: 'Debug',
      buildMachine: 'local',
      buildCommand: ['cargo', 'build'],
      executable: join(root, 'target', 'debug', 'anvilpass'),
      arguments: ['--dev'],
      remote: null,
    });

    writeFileSync(
      join(root, '.stim.json'),
      JSON.stringify({
        linux: {
          buildCommand: 'cargo build',
          executable: 'target/debug/demo',
          remote: 'remote-only',
          remoteBuild: 'remote',
        },
      }),
    );
    await expect(planLinux(ctx, root)).resolves.toMatchObject({ buildMachine: 'remote', remote: 'remote-only' });
    await expect(planLinux(ctx, root, 'auto', 'remote-only')).resolves.toMatchObject({
      buildMachine: 'remote-only',
      remote: 'auto',
    });
    await expect(planLinux(ctx, root, 'proxy')).rejects.toThrow(/no proxy backend/);
    await expect(runLinux(ctx, root, () => {}, 'eas')).rejects.toThrow(/no eas backend/);

    const childGit = join(root, 'child-checkout');
    mkdirSync(join(childGit, '.git'), { recursive: true });
    const childCtx = testContext({ cwd: childGit });
    await expect(planLinux(childCtx, root, undefined, 'local', 'Debug')).rejects.toMatchObject({
      code: 'STIM_NO_PROJECT',
    });
    await expect(runLinux(childCtx, root, () => {}, undefined, 'local', 'Debug')).rejects.toMatchObject({
      code: 'STIM_NO_PROJECT',
    });
  });

  test.skipIf(process.platform === 'linux')('refuses local stim linux off Linux', async () => {
    writeFileSync(
      join(root, '.stim.json'),
      JSON.stringify({
        linux: {
          product: 'Anvilpass',
          buildCommand: 'cargo build',
          executable: 'target/debug/anvilpass',
        },
      }),
    );
    const ctx = testContext({ cwd: root });
    await expect(runLinux(ctx, root, () => {})).rejects.toThrow(/local runs require Linux/);
  });

  test('reclaimProject retains workspace when a Linux runtime claim is unresolved', async () => {
    const prevHome = process.env.STIM_HOME;
    const stimHome = join(dir, 'stim-home');
    mkdirSync(stimHome, { recursive: true });
    process.env.STIM_HOME = stimHome;
    try {
      const claimDir = join(linuxRuntimeClaim(root), 'exclusive');
      mkdirSync(claimDir, { recursive: true });
      writeFileSync(join(claimDir, 'claim-bad.json'), '{not-valid-json');

      const result = await reclaimProject(root);
      expect(result.keptEntry).toBe(true);
      expect(result.failedDevices.some((item) => item.name === 'Linux app')).toBe(true);
      expect(existsSync(workspaceDir(root))).toBe(true);
    } finally {
      if (prevHome === undefined) delete process.env.STIM_HOME;
      else process.env.STIM_HOME = prevHome;
    }
  });

  test('decideStopAction interrupts live Linux runs on workspace stop', () => {
    expect(
      decideStopAction({
        stopSlot: undefined,
        holder: { command: 'linux', platform: 'linux', slot: 'default' },
        ownerIdentity: 'same',
        deviceSlots: [],
      }),
    ).toEqual({ action: 'interrupt' });
    expect(
      decideStopAction({
        stopSlot: 's1',
        holder: { command: 'linux', platform: 'linux', slot: 'default' },
        ownerIdentity: 'same',
        deviceSlots: ['s1'],
      }),
    ).toEqual({ action: 'proceed' });
    expect(
      decideStopAction({
        stopSlot: undefined,
        holder: { command: 'linux', platform: 'linux', slot: 'default' },
        ownerIdentity: 'unknown',
        deviceSlots: [],
      }),
    ).toEqual({ action: 'refuse' });
  });

  test('build progress and ledger preserve linux platform and phase durations', () => {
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
        platform: 'linux',
        slot: 'default',
        claim,
        now: () => clock,
      });
      clock += 250;
      progress.step('compile');
      clock += 750;

      const active = parseActiveBuild(readWorkspaceState(root)?.activeBuild);
      expect(active?.platform).toBe('linux');
      expect(active?.phase).toBe('compile');

      recordFinishedBuild(
        root,
        {
          platform: 'linux',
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
      expect(ledger[0]?.platform).toBe('linux');
      expect(ledger[0]?.outcome).toBe('succeeded');
      expect(ledger[0]?.phases.prepare).toBe(250);
      expect(ledger[0]?.phases.compile).toBe(750);
      expect(ledger[0]?.msg).toContain('linux build succeeded');

      const built = buildLedgerRecord({
        id: 'linux-1',
        now: clock,
        root,
        workspace: 'repo',
        branch: 'main',
        version: '0.0.0',
        outcome: 'cancelled',
        record: {
          platform: 'linux',
          status: 'failed',
          errorCode: 'STIM_CANCELLED',
          configuration: 'Debug',
          durationMs: 400,
          startedAt: '2026-12-12T12:00:00.000Z',
          cacheSkipped: true,
        },
        extras: { message: 'Linux build cancelled.' },
        phases: { compile: 400 },
        phase: 'compile',
      });
      expect(built.platform).toBe('linux');
      expect(built.outcome).toBe('cancelled');
    } finally {
      if (attempt.acquired) releaseClaim(attempt.acquired);
      if (prevHome === undefined) delete process.env.STIM_HOME;
      else process.env.STIM_HOME = prevHome;
    }
  });
});
