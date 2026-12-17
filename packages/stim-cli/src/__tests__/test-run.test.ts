import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  bunLockfileOnly,
  configuredWorkers,
  installedVitestVersion,
  packageManagerFor,
  planTestRun,
  testScriptFor,
  testWorkerCount,
  vitestVersionFor,
} from '../engine/test-run.ts';

test.each([
  { cores: 4, slots: 1, load1: 0.3, workers: 3, why: 'an idle 4-core machine leaves one core free' },
  {
    cores: 4,
    slots: 1,
    load1: 3.5,
    workers: 3,
    why: "a load under the core count, such as the last run's own workers, does not cut",
  },
  { cores: 4, slots: 1, load1: 8, workers: 1, why: 'a load of twice the cores halves the share' },
  { cores: 14, slots: 2, load1: 2, workers: 6, why: 'two slots split the cores but one' },
  { cores: 14, slots: 2, load1: 28, workers: 3, why: 'a loaded 14-core machine scales each share down' },
  { cores: 1, slots: 1, load1: 40, workers: 1, why: 'never under one worker' },
  { cores: 8, slots: 4, load1: 16, fixed: 2, workers: 2, why: 'concurrency.testWorkers is not cut by the load' },
  { cores: 8, slots: 1, load1: 0, fixed: 12, workers: 12, why: 'concurrency.testWorkers is not capped by the cores' },
])('$cores cores, $slots slots, load $load1: $workers workers ($why)', ({ cores, slots, load1, fixed, workers }) => {
  expect(testWorkerCount({ cores, slots, load1, fixed })).toBe(workers);
});

const pnpm = 'pnpm' as const;

test.each([
  {
    name: 'a direct Jest run gets the flag before its -- separator',
    argv: ['pnpm', 'exec', 'jest', '--', 'src/a.test.ts'],
    expected: ['pnpm', 'exec', 'jest', '--maxWorkers=3', '--', 'src/a.test.ts'],
  },
  {
    name: 'a direct Vitest run gets the flag too',
    argv: ['vitest', 'run'],
    expected: ['vitest', 'run', '--maxWorkers=3'],
  },
  { name: 'a Jest run that sets its own workers is left alone', argv: ['npx', 'jest', '-i'], expected: null },
  ...['-c./jest.e2e.config.js', '-w50%', '-ui'].map((word) => ({
    name: `a Jest short option with an attached value or in a cluster, ${word}, is left alone`,
    argv: ['jest', word],
    expected: null,
  })),
  ...['-c./vitest.e2e.ts', '-r./app'].map((word) => ({
    name: `a Vitest short option with an attached value, ${word}, is left alone`,
    argv: ['vitest', 'run', word],
    expected: null,
  })),
  { name: 'a Jest -u still gets the flag', argv: ['jest', '-u'], expected: ['jest', '-u', '--maxWorkers=3'] },
  { name: 'a Jest run naming another config is left alone', argv: ['jest', '-c', 'jest.e2e.js'], expected: null },
  { name: 'a Vitest run naming another config is left alone', argv: ['vitest', '--config', 'x.ts'], expected: null },
  {
    name: 'a plain jest test script gets the flag through pnpm without a separator',
    argv: ['pnpm', 'run', 'test'],
    script: 'jest --ci',
    manager: pnpm,
    expected: ['pnpm', 'run', 'test', '--maxWorkers=3'],
  },
  {
    name: 'npm needs the separator to forward the flag to the script',
    argv: ['npm', 'run', 'test'],
    script: 'vitest run',
    manager: 'npm' as const,
    expected: ['npm', 'run', 'test', '--', '--maxWorkers=3'],
  },
  {
    name: 'a script with its own -- would read the flag as a path, so it runs unchanged',
    argv: ['pnpm', 'run', 'test'],
    script: 'jest -- src',
    manager: pnpm,
    expected: null,
  },
  {
    name: 'a multi-command script runs unchanged',
    argv: ['pnpm', 'run', 'test'],
    script: 'jest\nnode --version',
    manager: pnpm,
    expected: null,
  },
  {
    name: 'a monorepo script runs unchanged',
    argv: ['pnpm', 'run', 'test'],
    script: 'pnpm -r test',
    manager: pnpm,
    expected: null,
  },
  {
    name: 'a project whose Vitest config may run serially keeps it',
    argv: ['vitest', 'run'],
    configured: { jest: false, vitest: true },
    expected: null,
  },
  { name: 'an unrecognised command runs unchanged', argv: ['turbo', 'run', 'test'], expected: null },
  {
    name: 'yarn exec drops the options after the binary, so it runs unchanged',
    argv: ['yarn', 'exec', 'jest'],
    expected: null,
  },
  { name: 'yarn drops the words before a --, so it runs unchanged', argv: ['yarn', 'jest', '--', 'a'], expected: null },
  {
    name: 'yarn without a -- forwards the flag',
    argv: ['yarn', 'jest', '--ci'],
    expected: ['yarn', 'jest', '--ci', '--maxWorkers=3'],
  },
  {
    name: 'a Vitest --minWorkers keeps the count out',
    argv: ['npx', 'vitest', 'run', '--minWorkers=4'],
    expected: null,
  },
  {
    name: 'pnpm jest runs a script named jest when there is one, so it is not a direct run',
    argv: ['pnpm', 'jest'],
    scripts: ['jest', 'test'],
    expected: null,
  },
  {
    name: 'Vitest 3.2.3 and earlier also get --minWorkers=1, since they default it to the cores but one',
    argv: ['vitest', 'run'],
    vitestVersion: '3.2.3',
    expected: ['vitest', 'run', '--maxWorkers=3', '--minWorkers=1'],
    applied: '--maxWorkers=3 --minWorkers=1',
  },
  {
    name: 'Vitest 3.2.4 gets only --maxWorkers',
    argv: ['vitest'],
    vitestVersion: '3.2.4',
    expected: ['vitest', '--maxWorkers=3'],
  },
  { name: 'Vitest before 1.3 runs unchanged', argv: ['vitest'], vitestVersion: '1.2.2', expected: null },
  { name: 'Vitest with no readable version runs unchanged', argv: ['vitest'], vitestVersion: null, expected: null },
  {
    name: 'Jest needs no Vitest version',
    argv: ['jest'],
    vitestVersion: null,
    expected: ['jest', '--maxWorkers=3'],
  },
  {
    name: 'node --test gets --test-concurrency right after --test, since node ignores options after a test file',
    argv: ['node', '--import', 'tsx', '--test', 'src/'],
    expected: ['node', '--import', 'tsx', '--test', '--test-concurrency=3', 'src/'],
    applied: '--test-concurrency=3',
  },
  { name: 'a --test after the script is the script argument', argv: ['node', 'run.js', '--test'], expected: null },
  {
    name: 'node --test with its own concurrency is left alone',
    argv: ['node', '--test', '--test-concurrency=1'],
    expected: null,
  },
  {
    name: 'NODE_OPTIONS setting the concurrency keeps the count out',
    argv: ['node', '--test'],
    nodeOptions: '--test-concurrency=2',
    expected: null,
  },
  {
    name: 'a node --test script with no test file gets the flag appended',
    argv: ['npm', 'run', 'test'],
    script: 'node --test --test-reporter spec',
    manager: 'npm' as const,
    expected: ['npm', 'run', 'test', '--', '--test-concurrency=3'],
    applied: '--test-concurrency=3',
  },
  {
    name: 'a node --test script naming test files runs unchanged, since an appended option would come after them',
    argv: ['pnpm', 'run', 'test'],
    script: 'node --test src/',
    manager: pnpm,
    expected: null,
  },
  {
    name: 'script arguments follow the flag, with one separator for npm',
    argv: ['npm', 'run', 'test'],
    script: 'jest --ci',
    manager: 'npm' as const,
    extra: ['src/a.test.ts', '--', 'x'],
    expected: ['npm', 'run', 'test', '--', '--maxWorkers=3', 'src/a.test.ts', '--', 'x'],
  },
  {
    name: 'script arguments that set the workers keep the count out, and still reach the script',
    argv: ['npm', 'run', 'test'],
    script: 'jest --ci',
    manager: 'npm' as const,
    extra: ['-i'],
    expected: ['npm', 'run', 'test', '--', '-i'],
    applied: null,
  },
])('$name', ({ argv, script, manager, configured, scripts, vitestVersion, extra, nodeOptions, expected, applied }) => {
  const plan = planTestRun({
    argv,
    workers: 3,
    script,
    manager,
    extra,
    configured,
    scripts,
    nodeOptions,
    vitestVersion: vitestVersion === undefined ? '5.0.4' : vitestVersion,
  });
  expect(plan.argv).toEqual(expected ?? argv);
  expect(plan.applied).toBe(applied !== undefined ? applied : expected ? '--maxWorkers=3' : null);
  expect(plan.applied === null).toBe(plan.skipped !== null);
});

test('cargo test uses environment variables so custom test harnesses keep their original argv', () => {
  const argv = ['cargo', 'test', '--test', 'custom_harness'];
  const plan = planTestRun({ argv, workers: 3 });
  expect(plan.argv).toEqual(argv);
  expect(plan.env).toEqual({ CARGO_BUILD_JOBS: '3', RUST_TEST_THREADS: '3' });
});

test.each([
  {
    name: 'the test phase gets XCTest workers and no build jobs',
    imports: 'import XCTest',
    argv: ['swift', 'test', '--skip-build', '--filter', 'A'],
    expected: ['swift', 'test', '--parallel', '--num-workers', '3', '--skip-build', '--filter', 'A'],
  },
  {
    name: 'a Swift Testing import keeps XCTest serial, and a build gets jobs',
    imports: '@testable import Kit\nimport Testing',
    argv: ['swift', 'test'],
    expected: ['swift', 'test', '--jobs', '3'],
  },
  {
    name: 'an import with an access level counts as a Swift Testing import',
    imports: 'internal import Testing',
    argv: ['swift', 'test', '--skip-build'],
    expected: ['swift', 'test', '--skip-build'],
  },
  {
    name: 'a command that sets jobs and parallelism runs unchanged',
    imports: 'import XCTest',
    argv: ['swift', 'test', '-Xswiftc', '-warnings-as-errors', '-j', '2', '--no-parallel'],
    expected: ['swift', 'test', '-Xswiftc', '-warnings-as-errors', '-j', '2', '--no-parallel'],
  },
])('swift test: $name', ({ imports, argv, expected }) => {
  const dir = mkdtempSync(join(tmpdir(), 'stim-swift-plan-'));
  try {
    mkdirSync(join(dir, 'Tests', 'KitTests'), { recursive: true });
    writeFileSync(join(dir, 'Tests', 'KitTests', 'KitTests.swift'), `${imports}\n`);
    expect(planTestRun({ argv, workers: 3, cwd: dir }).argv).toEqual(expected);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('nextest receives its thread limit before the test arguments', () => {
  const plan = planTestRun({ argv: ['cargo', 'nextest', 'run', '--', 'my_test'], workers: 3 });
  expect(plan.argv).toEqual(['cargo', 'nextest', 'run', '--test-threads', '3', '--', 'my_test']);
  expect(plan.env).toEqual({ CARGO_BUILD_JOBS: '3' });
});

test('nextest reads .config/nextest.toml from the Cargo workspace root, ignoring member configs and honoring --manifest-path', () => {
  const root = mkdtempSync(join(tmpdir(), 'stim-nextest-config-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const sub = join(root, 'crates', 'tool');
  mkdirSync(join(sub, '.config'), { recursive: true });
  writeFileSync(join(root, 'Cargo.toml'), '[workspace]\nmembers = ["crates/tool"]\n');
  writeFileSync(join(sub, 'Cargo.toml'), '[package]\nname = "tool"\nversion = "0.1.0"\n');
  writeFileSync(join(sub, '.config', 'nextest.toml'), '[profile.default]\n  test-threads = 1\n');
  // Member-only config is ignored by nextest when a workspace root exists.
  expect(planTestRun({ argv: ['cargo', 'nextest', 'run'], workers: 3, cwd: sub })).toMatchObject({
    argv: ['cargo', 'nextest', 'run', '--test-threads', '3'],
    env: { CARGO_BUILD_JOBS: '3' },
  });
  // Workspace root config applies to direct runs in members and to --manifest-path runs.
  mkdirSync(join(root, '.config'), { recursive: true });
  writeFileSync(join(root, '.config', 'nextest.toml'), '[profile.default]\n  test-threads = 1\n');
  const direct = ['cargo', 'nextest', 'run'];
  const directPlan = planTestRun({ argv: direct, workers: 3, cwd: sub });
  expect(directPlan.argv).toEqual(direct);
  expect(directPlan.env).toBeUndefined();
  const caller = join(root, 'other');
  mkdirSync(caller, { recursive: true });
  const viaManifest = ['cargo', 'nextest', 'run', '--manifest-path', '../crates/tool/Cargo.toml'];
  const manifestPlan = planTestRun({ argv: viaManifest, workers: 3, cwd: caller });
  expect(manifestPlan.argv).toEqual(viaManifest);
  expect(manifestPlan.env).toBeUndefined();

  // An implicit path-dependency member (unlisted in `members`, not in `exclude`) still uses the workspace root config.
  const shared = join(root, 'shared');
  mkdirSync(shared, { recursive: true });
  writeFileSync(join(shared, 'Cargo.toml'), '[package]\nname = "shared"\nversion = "0.1.0"\n');
  const sharedPlan = planTestRun({ argv: ['cargo', 'nextest', 'run'], workers: 3, cwd: shared });
  expect(sharedPlan.argv).toEqual(['cargo', 'nextest', 'run']);
  expect(sharedPlan.env).toBeUndefined();

  // Cargo `exclude` matches literal paths, not wildcards, so `standalone-*` does not exclude `standalone-a`.
  writeFileSync(
    join(root, 'Cargo.toml'),
    '[workspace]\nmembers = ["crates/tool"]\nexclude = ["standalone", "standalone-*"]\n',
  );
  const wildcardMember = join(root, 'standalone-a');
  mkdirSync(wildcardMember, { recursive: true });
  writeFileSync(join(wildcardMember, 'Cargo.toml'), '[package]\nname = "standalone-a"\nversion = "0.1.0"\n');
  const wildcardPlan = planTestRun({ argv: ['cargo', 'nextest', 'run'], workers: 3, cwd: wildcardMember });
  expect(wildcardPlan.argv).toEqual(['cargo', 'nextest', 'run']);
  expect(wildcardPlan.env).toBeUndefined();

  // An excluded crate keeps its own root and its own `.config/nextest.toml` rather than inheriting the parent workspace.
  const excluded = join(root, 'standalone');
  mkdirSync(excluded, { recursive: true });
  writeFileSync(join(excluded, 'Cargo.toml'), '[package]\nname = "standalone"\nversion = "0.1.0"\n');
  expect(planTestRun({ argv: ['cargo', 'nextest', 'run'], workers: 3, cwd: excluded })).toMatchObject({
    argv: ['cargo', 'nextest', 'run', '--test-threads', '3'],
    env: { CARGO_BUILD_JOBS: '3' },
  });
  mkdirSync(join(excluded, '.config'), { recursive: true });
  writeFileSync(join(excluded, '.config', 'nextest.toml'), '[profile.default]\ntest-threads = 1\n');
  const excludedPlan = planTestRun({ argv: ['cargo', 'nextest', 'run'], workers: 3, cwd: excluded });
  expect(excludedPlan.argv).toEqual(['cargo', 'nextest', 'run']);
  expect(excludedPlan.env).toBeUndefined();

  // Explicit `package.workspace = "../ws"` resolves to the sibling workspace's `.config/nextest.toml`.
  const siblingBase = mkdtempSync(join(tmpdir(), 'stim-cargo-sibling-ws-'));
  onTestFinished(() => rmSync(siblingBase, { recursive: true, force: true }));
  const siblingWs = join(siblingBase, 'ws');
  const siblingPkg = join(siblingBase, 'pkg');
  mkdirSync(join(siblingWs, '.config'), { recursive: true });
  mkdirSync(siblingPkg, { recursive: true });
  writeFileSync(join(siblingWs, 'Cargo.toml'), '[workspace]\nmembers = ["../pkg"]\n');
  writeFileSync(join(siblingWs, '.config', 'nextest.toml'), '[profile.default]\ntest-threads = 1\n');
  writeFileSync(join(siblingPkg, 'Cargo.toml'), '[package]\nname = "pkg"\nversion = "0.1.0"\nworkspace = "../ws"\n');
  const siblingPlan = planTestRun({ argv: ['cargo', 'nextest', 'run'], workers: 3, cwd: siblingPkg });
  expect(siblingPlan.argv).toEqual(['cargo', 'nextest', 'run']);
  expect(siblingPlan.env).toBeUndefined();

  // A profile-specific `test-threads` only disables sizing when that profile is active.
  const profRoot = mkdtempSync(join(tmpdir(), 'stim-nextest-profile-'));
  onTestFinished(() => rmSync(profRoot, { recursive: true, force: true }));
  mkdirSync(join(profRoot, '.config'), { recursive: true });
  writeFileSync(join(profRoot, 'Cargo.toml'), '[workspace]\n');
  writeFileSync(
    join(profRoot, '.config', 'nextest.toml'),
    '[profile.serial]\ntest-threads = 1\n[profile.ci]\ninherits = "serial"\n',
  );
  expect(planTestRun({ argv: ['cargo', 'nextest', 'run'], workers: 3, cwd: profRoot })).toMatchObject({
    argv: ['cargo', 'nextest', 'run', '--test-threads', '3'],
    env: { CARGO_BUILD_JOBS: '3' },
  });
  for (const ciArgv of [
    ['cargo', 'nextest', 'run', '--profile', 'ci'],
    ['cargo', 'nextest', 'run', '-P=ci'],
  ]) {
    const ciPlan = planTestRun({ argv: ciArgv, workers: 3, cwd: profRoot });
    expect(ciPlan.argv).toEqual(ciArgv);
    expect(ciPlan.env).toBeUndefined();
  }

  // Inline table definitions under `[profile]` are respected too.
  writeFileSync(join(profRoot, '.config', 'nextest.toml'), '[profile]\ndefault = { test-threads = 1 }\n');
  const inlinePlan = planTestRun({ argv: ['cargo', 'nextest', 'run'], workers: 4, cwd: profRoot });
  expect(inlinePlan.argv).toEqual(['cargo', 'nextest', 'run']);
  expect(inlinePlan.env).toBeUndefined();
});

test('Cargo keeps build.jobs from the invocation directory even when --manifest-path points elsewhere', () => {
  const root = mkdtempSync(join(tmpdir(), 'stim-cargo-manifest-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const caller = join(root, 'caller');
  const other = join(root, 'crate');
  mkdirSync(join(caller, '.cargo'), { recursive: true });
  mkdirSync(other, { recursive: true });
  writeFileSync(join(caller, '.cargo', 'config.toml'), '[build]\njobs = 1\n');
  writeFileSync(join(other, 'Cargo.toml'), '[package]\nname = "crate"\nversion = "0.1.0"\n');
  const argv = ['cargo', 'test', '--manifest-path', '../crate/Cargo.toml'];
  const plan = planTestRun({ argv, workers: 3, cwd: caller });
  expect(plan.argv).toEqual(argv);
  expect(plan.env).toBeUndefined();
});

test.each([
  { args: ['test', '-j2'], env: {}, why: 'Cargo already limits build jobs' },
  { args: ['test', '-qj1'], env: {}, why: 'Cargo already limits build jobs via clustered short flags' },
  { args: ['test', '--', '--test-threads=1'], env: {}, why: 'libtest already limits threads' },
  { args: ['test'], env: { CARGO_BUILD_JOBS: '1' }, why: 'the caller sets build jobs in its environment' },
  { args: ['nextest', 'run', '--build-jobs=1'], env: {}, why: 'nextest already limits build jobs' },
  { args: ['nextest', 'run', '--tool-config-file', 'custom.toml'], env: {}, why: 'nextest loads an extra tool config' },
])('leaves cargo $args unchanged when $why', ({ args, env }) => {
  const argv = ['cargo', ...args];
  const plan = planTestRun({ argv, workers: 3, env });
  expect(plan.argv).toEqual(argv);
  expect(plan.env).toBeUndefined();
  expect(plan.applied).toBeNull();
});

test.each([
  { label: 'bare keys', content: '[build]\njobs = 1\n' },
  { label: 'quoted keys', content: '["build"]\n"jobs" = 1\n' },
  { label: 'quoted dotted keys', content: '\'build\'."jobs" = 1\n' },
  { label: 'inline table', content: 'build = { jobs = 1 }\n' },
  { label: '[env] RUST_TEST_THREADS', content: '[env]\nRUST_TEST_THREADS = "1"\n' },
  { label: '[env] RUST_TEST_THREADS.value', content: '[env]\nRUST_TEST_THREADS.value = "1"\n' },
  { label: 'top-level include', content: 'include = ["extra.toml"]\n' },
])('Cargo keeps build.jobs configured with $label in an ancestor directory', ({ content }) => {
  const root = mkdtempSync(join(tmpdir(), 'stim-cargo-config-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '.cargo'));
  writeFileSync(join(root, '.cargo', 'config.toml'), content);
  const cwd = join(root, 'crate');
  mkdirSync(cwd);
  const argv = ['cargo', 'test'];
  const plan = planTestRun({ argv, workers: 3, cwd });
  expect(plan.argv).toEqual(argv);
  expect(plan.env).toBeUndefined();
});

test.each([
  { file: 'jest.config.json', text: '{"maxWorkers":1}', expected: { jest: true, vitest: false } },
  { file: 'jest.config.json', text: '{"testEnvironment":"node"}', expected: { jest: false, vitest: false } },
  { file: 'jest.config.js', text: 'module.exports = { maxWorkers: 2 };', expected: { jest: true, vitest: false } },
  { file: 'jest.config.cjs', text: "module.exports = { preset: 'ts-jest' };", expected: { jest: true, vitest: false } },
  {
    file: 'jest.config.js',
    text: "module.exports = { preset: 'react-native', setupFiles: [require.resolve('./setup.js')] };",
    expected: { jest: false, vitest: false },
  },
  {
    file: 'jest.config.js',
    text: "module.exports = { preset: 'jest-expo' };",
    expected: { jest: false, vitest: false },
  },
  {
    file: 'jest.config.js',
    text: "module.exports = { preset: 'jest-expo/universal' };",
    expected: { jest: true, vitest: false },
  },
  {
    file: 'jest.config.js',
    text: "module.exports = require('@acme/jest-config');",
    expected: { jest: true, vitest: false },
  },
  {
    file: 'jest.config.ts',
    text: "import type { Config } from 'jest'; const config: Config = { verbose: true }; export default config;",
    expected: { jest: false, vitest: false },
  },
  {
    file: 'jest.config.ts',
    text: "import { createDefaultPreset } from 'ts-jest'; export default { ...createDefaultPreset() };",
    expected: { jest: true, vitest: false },
  },
  {
    file: 'vitest.config.ts',
    text: "import shared from '@acme/vitest-config'; export default shared;",
    expected: { jest: false, vitest: true },
  },
  {
    file: 'vitest.config.ts',
    text: "import { configDefaults, defineConfig } from 'vitest/config'; import { resolve } from 'node:path'; export default defineConfig({ test: { exclude: [...configDefaults.exclude, 'e2e/**'], root: resolve('.') } });",
    expected: { jest: false, vitest: false },
  },
  {
    file: 'jest.config.mjs',
    text: "import base from './base.mjs'; export default base;",
    expected: { jest: true, vitest: false },
  },
  {
    file: 'vitest.config.ts',
    text: "import { defineConfig } from 'vitest/config'; export default defineConfig({ test: { minWorkers: 4 } });",
    expected: { jest: false, vitest: true },
  },
  {
    file: 'vite.config.mts',
    text: "import { defineConfig } from 'vite'; export default defineConfig({ test: { globals: true } });",
    expected: { jest: false, vitest: false },
  },
  {
    file: 'vite.config.js',
    text: "import shared from './shared.js'; export default { ...shared, test: {} };",
    expected: { jest: false, vitest: true },
  },
  { file: 'vitest.workspace.ts', text: "export default ['packages/*'];", expected: { jest: false, vitest: true } },
])('$file with $text', ({ file, text, expected }) => {
  const root = mkdtempSync(join(tmpdir(), 'stim-test-run-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'package.json'), '{}');
  writeFileSync(join(root, file), text);
  expect(configuredWorkers(root)).toEqual(expected);
});

test('a package.json jest key with an unknown preset counts as set, a React Native preset or an unrelated key does not', () => {
  const root = mkdtempSync(join(tmpdir(), 'stim-test-run-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ jest: { testEnvironment: 'node' } }));
  expect(configuredWorkers(root).jest).toBe(false);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ jest: { preset: 'react-native' } }));
  expect(configuredWorkers(root).jest).toBe(false);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ jest: { preset: 'ts-jest' } }));
  expect(configuredWorkers(root).jest).toBe(true);
});

test('finds the nearest lockfile, package.json and runner config above the working directory', () => {
  const root = mkdtempSync(join(tmpdir(), 'stim-test-run-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const pkg = join(root, 'packages', 'app');
  mkdirSync(join(pkg, 'src'), { recursive: true });
  writeFileSync(join(root, 'yarn.lock'), '');
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ scripts: { test: 'jest' } }));
  expect(packageManagerFor(join(pkg, 'src'))).toBe('yarn');
  expect(testScriptFor(join(pkg, 'src'))).toBe('jest');
  expect(configuredWorkers(pkg)).toEqual({ jest: false, vitest: false });
  writeFileSync(join(root, 'vitest.config.ts'), 'export default { test: { fileParallelism: false } };');
  expect(configuredWorkers(join(pkg, 'src'))).toEqual({ jest: false, vitest: false });
  writeFileSync(join(pkg, 'vitest.config.ts'), 'export default { test: { fileParallelism: false } };');
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ scripts: {}, jest: { maxWorkers: '50%' } }));
  expect(testScriptFor(pkg)).toBeNull();
  expect(configuredWorkers(join(pkg, 'src'))).toEqual({ jest: true, vitest: true });
});

test('a worker installs nothing only when every lockfile from the package up to the repository is Bun', () => {
  const root = mkdtempSync(join(tmpdir(), 'stim-test-run-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  mkdirSync(join(repo, '.git'), { recursive: true });
  writeFileSync(join(root, 'bun.lock'), '');
  expect(bunLockfileOnly(repo)).toBe(false);
  writeFileSync(join(repo, 'bun.lock'), '');
  expect(bunLockfileOnly(repo)).toBe(true);
  writeFileSync(join(repo, 'package-lock.json'), '{}');
  expect(bunLockfileOnly(repo)).toBe(false);
  const pkg = join(repo, 'packages', 'app');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, 'bun.lock'), '');
  expect(bunLockfileOnly(pkg)).toBe(false);
});

test('a gitignored lockfile does not count, since the sync to a worker leaves it out', () => {
  const repo = mkdtempSync(join(tmpdir(), 'stim-test-run-'));
  onTestFinished(() => rmSync(repo, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', repo]);
  writeFileSync(join(repo, '.gitignore'), 'bun.lock\n');
  writeFileSync(join(repo, 'bun.lock'), '');
  expect(bunLockfileOnly(repo)).toBe(false);
  rmSync(join(repo, '.gitignore'));
  expect(bunLockfileOnly(repo)).toBe(true);
});

test('reads the Vitest version from the nearest node_modules above the package', () => {
  const root = mkdtempSync(join(tmpdir(), 'stim-test-run-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const pkg = join(root, 'packages', 'app');
  mkdirSync(pkg, { recursive: true });
  expect(installedVitestVersion(pkg)).toBeNull();
  mkdirSync(join(root, 'node_modules', 'vitest'), { recursive: true });
  writeFileSync(join(root, 'node_modules', 'vitest', 'package.json'), JSON.stringify({ version: '3.1.4' }));
  expect(installedVitestVersion(pkg)).toBe('3.1.4');
  mkdirSync(join(pkg, 'node_modules', 'vitest'), { recursive: true });
  writeFileSync(join(pkg, 'node_modules', 'vitest', 'package.json'), JSON.stringify({ version: '5.0.4' }));
  expect(installedVitestVersion(pkg)).toBe('5.0.4');
});

test('reads the Vitest version of the executable a bare or path vitest runs, and of node_modules for launchers', () => {
  const root = mkdtempSync(join(tmpdir(), 'stim-test-run-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const pkg = (dir: string, json: object) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify(json));
  };
  const app = join(root, 'app');
  pkg(join(app, 'node_modules', 'vitest'), { name: 'vitest', version: '5.0.4' });
  mkdirSync(join(app, 'node_modules', '.bin'));
  writeFileSync(join(app, 'node_modules', '.bin', 'vitest'), '');
  const global = join(root, 'global', 'lib', 'node_modules', 'vitest');
  pkg(global, { name: 'vitest', version: '2.1.9' });
  writeFileSync(join(global, 'vitest.mjs'), '');
  mkdirSync(join(root, 'global', 'bin'));
  symlinkSync(join(global, 'vitest.mjs'), join(root, 'global', 'bin', 'vitest'));
  mkdirSync(join(root, 'usr', 'bin'), { recursive: true });
  writeFileSync(join(root, 'usr', 'bin', 'vitest'), '');
  const found = (path: string | null) => () => path;
  expect(vitestVersionFor(['vitest', 'run'], app, found(join(root, 'global', 'bin', 'vitest')))).toBe('2.1.9');
  expect(vitestVersionFor(['vitest', 'run'], app, found(join(app, 'node_modules', '.bin', 'vitest')))).toBe('5.0.4');
  expect(vitestVersionFor(['vitest', 'run'], app, found(null))).toBeNull();
  const wrapper = join(root, 'usr', 'bin', 'vitest');
  expect(vitestVersionFor([wrapper, 'run'], app, found(wrapper))).toBeNull();
  expect(vitestVersionFor(['npx', 'vitest'], app, found(null))).toBe('5.0.4');
  const globalBin = join(root, 'global', 'bin', 'vitest');
  expect(vitestVersionFor(['pnpm', 'exec', globalBin, 'run'], app, found(globalBin))).toBe('2.1.9');
  expect(vitestVersionFor(['npx', wrapper, 'run'], app, found(wrapper))).toBeNull();
  expect(vitestVersionFor(['bunx', './missing/vitest'], app, found(null))).toBeNull();
  expect(vitestVersionFor(['npm', 'run', 'test'], app, found(null))).toBe('5.0.4');
});
