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
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { runLinux } from '../commands/linux.ts';
import { reclaimProject } from '../devices/reclaim.ts';
import { buildLedgerRecord } from '../engine/build-ledger.ts';
import { parseActiveBuild, recordFinishedBuild, startBuildProgress } from '../engine/build-progress.ts';
import { decideStopAction } from '../engine/native-run.ts';
import {
  detectLinuxProject,
  resolveLinuxAppPlan,
  resolveLinuxConfiguration,
  stageLinuxApp,
} from '../integrations/linux-project.ts';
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

  test('pins Cargo --target-dir for inferred and direct target/<config>/ overrides while honoring custom/nested target dirs', () => {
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

    expect(() => resolveLinuxAppPlan(member, { linux: { executable: 'out/debug/desktop' } }, 'debug', {})).toThrow(
      /does not match the Cargo Debug output directory/i,
    );

    const customTarget = resolveLinuxAppPlan(member, { linux: { executable: 'out/debug/desktop' } }, 'debug', {
      CARGO_TARGET_DIR: join(member, 'out'),
    });
    expect(customTarget.buildCommand).toEqual(['cargo', 'build']);
    expect(customTarget.executable).toBe(join(member, 'out', 'debug', 'desktop'));

    mkdirSync(join(member, '.cargo'), { recursive: true });
    writeFileSync(join(member, '.cargo', 'config.toml'), '[build]\ntarget-dir = "target/desktop"\n');
    const nestedTarget = resolveLinuxAppPlan(
      member,
      { linux: { executable: 'target/desktop/debug/desktop' } },
      'debug',
      {},
    );
    expect(nestedTarget.buildCommand).toEqual(['cargo', 'build']);
    expect(nestedTarget.executable).toBe(join(member, 'target', 'desktop', 'debug', 'desktop'));

    const directOverride = resolveLinuxAppPlan(
      member,
      { linux: { executable: 'target/release/desktop' } },
      'release',
      {},
    );
    expect(directOverride.buildCommand).toEqual([
      'cargo',
      'build',
      '--target-dir',
      join(member, 'target'),
      '--release',
    ]);
  });

  test('ties Cargo virtual workspace executable overrides to workspace member targets and rejects stale/mismatched configs', () => {
    const wsRoot = join(dir, 'virtual-ws');
    mkdirSync(join(wsRoot, 'viewer', 'src'), { recursive: true });
    mkdirSync(join(wsRoot, 'helper', 'src'), { recursive: true });
    writeFileSync(
      join(wsRoot, 'Cargo.toml'),
      `[workspace]
members = ["viewer", "helper"]
default-members = ["helper"]
`,
    );
    writeFileSync(join(wsRoot, 'viewer', 'Cargo.toml'), '[package]\nname = "viewer"\nversion = "0.1.0"\n');
    writeFileSync(join(wsRoot, 'viewer', 'src', 'main.rs'), 'fn main() {}\n');
    writeFileSync(join(wsRoot, 'helper', 'Cargo.toml'), '[package]\nname = "helper"\nversion = "0.1.0"\n');
    writeFileSync(join(wsRoot, 'helper', 'src', 'main.rs'), 'fn main() {}\n');

    const debugPlan = resolveLinuxAppPlan(wsRoot, { linux: { executable: 'target/debug/viewer' } }, 'debug', {});
    expect(debugPlan.buildCommand).toEqual([
      'cargo',
      'build',
      '--target-dir',
      join(wsRoot, 'target'),
      '-p',
      'viewer',
      '--bin',
      'viewer',
    ]);
    expect(debugPlan.executable).toBe(join(wsRoot, 'target', 'debug', 'viewer'));

    expect(() => resolveLinuxAppPlan(wsRoot, { linux: { executable: 'target/debug/viewer' } }, 'release', {})).toThrow(
      /does not match the Cargo Release output directory/i,
    );

    expect(() =>
      resolveLinuxAppPlan(wsRoot, { linux: { executable: 'target/debug/nonexistent' } }, 'debug', {}),
    ).toThrow(/does not match a declared Cargo binary target/i);

    const releasePlan = resolveLinuxAppPlan(wsRoot, { linux: { executable: 'out/release/viewer' } }, 'release', {
      CARGO_TARGET_DIR: 'out',
    });
    expect(releasePlan.buildCommand).toEqual(['cargo', 'build', '--release', '-p', 'viewer', '--bin', 'viewer']);
    expect(releasePlan.executable).toBe(join(wsRoot, 'out', 'release', 'viewer'));
  });

  test('honors Cargo [build] target arrays and rejects multi-target or non-string targets fail-closed', () => {
    const wsRoot = join(dir, 'cargo-target-array-ws');
    mkdirSync(join(wsRoot, '.cargo'), { recursive: true });
    mkdirSync(join(wsRoot, 'viewer', 'src'), { recursive: true });
    mkdirSync(join(wsRoot, 'helper', 'src'), { recursive: true });
    writeFileSync(
      join(wsRoot, 'Cargo.toml'),
      `[workspace]
members = ["viewer", "helper"]
default-members = ["helper"]
`,
    );
    writeFileSync(join(wsRoot, 'viewer', 'Cargo.toml'), '[package]\nname = "viewer"\nversion = "0.1.0"\n');
    writeFileSync(join(wsRoot, 'viewer', 'src', 'main.rs'), 'fn main() {}\n');
    writeFileSync(join(wsRoot, 'helper', 'Cargo.toml'), '[package]\nname = "helper"\nversion = "0.1.0"\n');
    writeFileSync(join(wsRoot, 'helper', 'src', 'main.rs'), 'fn main() {}\n');

    writeFileSync(join(wsRoot, '.cargo', 'config.toml'), '[build]\ntarget = ["aarch64-apple-darwin"]\n');
    expect(() => resolveLinuxAppPlan(wsRoot, { linux: { executable: 'target/debug/viewer' } }, 'debug', {})).toThrow(
      /does not match the Cargo Debug output directory/i,
    );

    const matchingArrayPlan = resolveLinuxAppPlan(
      wsRoot,
      { linux: { executable: 'target/aarch64-apple-darwin/debug/viewer' } },
      'debug',
      {},
    );
    expect(matchingArrayPlan.buildCommand).toEqual([
      'cargo',
      'build',
      '--target-dir',
      join(wsRoot, 'target'),
      '-p',
      'viewer',
      '--bin',
      'viewer',
    ]);
    expect(matchingArrayPlan.executable).toBe(join(wsRoot, 'target', 'aarch64-apple-darwin', 'debug', 'viewer'));

    writeFileSync(join(wsRoot, '.cargo', 'config.toml'), '[build]\ntarget = [\n  "aarch64-apple-darwin",\n]\n');
    expect(
      resolveLinuxAppPlan(wsRoot, { linux: { executable: 'target/aarch64-apple-darwin/debug/viewer' } }, 'debug', {})
        .executable,
    ).toBe(join(wsRoot, 'target', 'aarch64-apple-darwin', 'debug', 'viewer'));

    writeFileSync(
      join(wsRoot, '.cargo', 'config.toml'),
      '[build]\ntarget = ["aarch64-apple-darwin", "x86_64-unknown-linux-gnu"]\n',
    );
    expect(() => resolveLinuxAppPlan(wsRoot, { linux: { executable: 'target/debug/viewer' } }, 'debug', {})).toThrow(
      /multiple targets.*Set linux\.buildCommand and linux\.executable/i,
    );

    writeFileSync(join(wsRoot, '.cargo', 'config.toml'), '[build]\ntarget = 123\n');
    expect(() => resolveLinuxAppPlan(wsRoot, { linux: { executable: 'target/debug/viewer' } }, 'debug', {})).toThrow(
      /unsupported or unparseable.*Set linux\.buildCommand and linux\.executable/i,
    );

    writeFileSync(join(wsRoot, '.cargo', 'config.toml'), '[build]\ntarget = []\n');
    expect(() => resolveLinuxAppPlan(wsRoot, { linux: { executable: 'target/debug/viewer' } }, 'debug', {})).toThrow(
      /empty array.*Set linux\.buildCommand and linux\.executable/i,
    );

    const singleCrate = join(dir, 'cargo-target-array-crate');
    mkdirSync(join(singleCrate, '.cargo'), { recursive: true });
    mkdirSync(join(singleCrate, 'src'), { recursive: true });
    writeFileSync(join(singleCrate, 'Cargo.toml'), '[package]\nname = "viewer"\nversion = "0.1.0"\n');
    writeFileSync(join(singleCrate, 'src', 'main.rs'), 'fn main() {}\n');
    writeFileSync(join(singleCrate, '.cargo', 'config.toml'), '[build]\ntarget = ["x86_64-unknown-linux-gnu"]\n');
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

  test('detects Meson GTK projects including subdir("src") and meson.project_name() while skipping sibling git repos', () => {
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
      configureReadyFile: join(root, 'build', 'debug', 'build.ninja'),
      buildCommand: ['meson', 'compile', '-C', join(root, 'build', 'debug'), 'src/gtk-notes'],
      executable: join(root, 'build', 'debug', 'src', 'gtk-notes'),
      arguments: [],
      kind: 'meson',
    });

    expect(() => resolveLinuxAppPlan(root, { linux: { executable: 'build/debug/src/gtk-notes' } }, 'release')).toThrow(
      /does not match the Meson Release build directory/i,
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
      configureReadyFile: join(root, 'build', 'release', 'CMakeCache.txt'),
      buildCommand: ['cmake', '--build', join(root, 'build', 'release'), '--target', 'anvil-gtk'],
      executable: join(root, 'build', 'release', 'anvil-gtk'),
      arguments: [],
      kind: 'cmake',
    });
  });

  test('honors CMake add_subdirectory binary_dir and refuses unsupported binary_dir layouts', () => {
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

    const renamedRoot = join(dir, 'cmake-output-name');
    mkdirSync(renamedRoot, { recursive: true });
    writeFileSync(
      join(renamedRoot, 'CMakeLists.txt'),
      `cmake_minimum_required(VERSION 3.22)
project(viewer-app C)
add_executable(viewer EXCLUDE_FROM_ALL main.c)
set_target_properties(viewer PROPERTIES OUTPUT_NAME viewer-app)
`,
    );
    const renamedPlan = resolveLinuxAppPlan(
      renamedRoot,
      { linux: { product: 'viewer', executable: 'build/debug/viewer-app' } },
      'debug',
    );
    expect(renamedPlan.buildCommand).toEqual([
      'cmake',
      '--build',
      join(renamedRoot, 'build', 'debug'),
      '--target',
      'viewer',
    ]);
    expect(() =>
      resolveLinuxAppPlan(renamedRoot, { linux: { executable: 'build/debug/viewer-app' } }, 'debug'),
    ).toThrow(/does not match a unique declared CMake target/i);
    expect(() =>
      resolveLinuxAppPlan(
        renamedRoot,
        { linux: { product: 'viewer', executable: 'build/debug/viewer-app' } },
        'release',
      ),
    ).toThrow(/does not match the CMake Release build directory/i);

    writeFileSync(
      join(cmakeRoot, 'CMakeLists.txt'),
      `cmake_minimum_required(VERSION 3.22)
project(viewer-app C)
add_subdirectory(src \${CUSTOM_BIN_DIR})
`,
    );
    expect(() => resolveLinuxAppPlan(cmakeRoot, {}, 'debug')).toThrow(
      /unsupported add_subdirectory binary directory.*Set linux\.executable/i,
    );

    writeFileSync(
      join(cmakeRoot, 'CMakeLists.txt'),
      `cmake_minimum_required(VERSION 3.22)
project(viewer-app C)
add_subdirectory(src ../outside)
`,
    );
    expect(() => resolveLinuxAppPlan(cmakeRoot, {}, 'debug')).toThrow(
      /unsupported add_subdirectory binary directory.*Set linux\.executable/i,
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
      /Set linux\.buildCommand/,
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
  });
});

describe('planLinux and runLinux refusals', () => {
  test('planLinux resolves cross-platform plan and refuses remote-only, named remote builds, and eas/proxy', async () => {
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

    await expect(planLinux(ctx, root, undefined, 'remote-only', 'Debug')).rejects.toThrow(/remote-only never builds/);
    await expect(runLinux(ctx, root, () => {}, undefined, 'remote-only')).rejects.toThrow(/remote-only never builds/);
    await expect(runLinux(ctx, root, () => {}, 'ubuntu-vm')).rejects.toThrow(/Hosted Linux execution.*not yet enabled/);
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
