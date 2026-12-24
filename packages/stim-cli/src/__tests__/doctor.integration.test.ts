import { mockFixedAgentDeviceMissing } from './_mock-fixed-agent-device-missing.ts';
import { reactNativeProjectDoctor, reactNativeDoctorSuccessLines } from '../integrations/react-native-doctor.ts';
import { writeEndedOwnerRecord } from './_parity-fixture.ts';
import { execFileSync, execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { getProject } from '../workspace/config.ts';
import { releaseClaim, tryAcquireClaim } from '../ownership-claim.ts';
import { recordPrebuild } from '../engine/prebuild.ts';
import {
  checkBuildCacheProvider,
  checkOffloadCandidate,
  checkCompilationCache,
  checkCcacheConflict,
  checkCcacheInstalled,
  checkEasAuth,
  checkFingerprintParity,
  checkMetroCache,
  detectFingerprintParity,
  checkRemoteDevice,
  checkSimSlim,
  checkDeviceSigning,
  deviceWorkflowPlausible,
  checkMainCheckout,
  reactNativeDoctorFindings,
  type DoctorInspectionOptions,
  runDoctor as inspectDoctor,
  checkConcurrency,
  type Finding,
} from '../diagnostics/doctor.ts';
import { parseCmakeCacheLauncher } from '../diagnostics/doctor-cxx.ts';
import { runCli } from '../cli/define-op.ts';
import { holdDaemonClaim, serveStimdSocket } from './_stimd-socket.ts';
import * as historyHelper from '../fsevents-helper.ts';
import {
  doctorOp,
  doctorSuccessLines,
  parseDoctorPlatform,
  repairDoctorReport,
  shadowedStimFinding,
} from '../commands/doctor.ts';
import { daemonDir, daemonSnapshotFile, statsFile, type StatsPlacement } from '@stim-cli/core/state';
import { getExecutor, resetExecutor, setExecutor } from '../exec.ts';
import type { EasAuthResult } from '../engine/remote-cache.ts';
import { workspaceDerivedData } from '../workspace/paths.ts';
import assert from 'node:assert';
import { buildCacheKey, workspaceName } from '@stim-cli/core';
import { processContext } from '../cli-operation.ts';
import {
  analyzeStimVersions,
  compareStimVersions,
  inspectStimVersions,
  parseStimVersionOutput,
} from '../diagnostics/stim-installations.ts';

vi.mock('../engine/ios-signing.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../engine/ios-signing.ts')>()),
  probeSigningIdentities: async () => [{ sha1: 'A'.repeat(40), name: 'Apple Development: Doctor Test (TEAMID5678)' }],
}));

async function runDoctor(root: string, options: DoctorInspectionOptions = {}) {
  return (await inspectDoctor(root, options, [reactNativeDoctorFindings])).findings;
}

test('doctor reports missing sccache only for a Cargo project without a configured wrapper', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stim-rust-doctor-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = { PATH: root, HOME: root };
  const options: DoctorInspectionOptions = { host: 'linux', platforms: [], remoteEnv: env };
  const findings = async () =>
    (await inspectDoctor(root, options)).findings.filter((value) => value.code === 'sccache-missing');
  expect(await findings()).toEqual([]);
  writeFileSync(join(root, 'Cargo.toml'), '[workspace]\n');
  expect(await findings()).toEqual([
    expect.objectContaining({ level: 'note', fix: expect.stringContaining('Install sccache') }),
  ]);
  env.RUSTC_WRAPPER = '';
  expect(await findings()).toEqual([]);

  await expect(repairDoctorReport(processContext(root), undefined, '0.0.0')).rejects.toMatchObject({
    code: 'STIM_NO_PROJECT',
  });
});

async function runProjectDoctor(root: string, options: DoctorInspectionOptions = {}) {
  const { findings, context } = await inspectDoctor(root, options, [reactNativeDoctorFindings]);
  const doctor = reactNativeProjectDoctor(root);
  assert(doctor.inspectAsync);
  return [...findings, ...(await doctor.inspectAsync(context))];
}

const testStimVersions = analyzeStimVersions('1.2.3', '/tools/stim-cli', []);

let testHome: string;

beforeEach(() => {
  testHome = mkdtempSync(join(tmpdir(), 'stim-doctor-test-home-'));
  process.env.STIM_HOME = testHome;
});

afterEach(() => {
  delete process.env.STIM_HOME;
  rmSync(testHome, { recursive: true, force: true });
});

describe('offload-candidate', () => {
  const now = Date.parse('2026-10-06T12:00:00Z');
  const peer = { OS: 'macOS', Online: true };
  const cold: StatsPlacement = {
    at: new Date(now).toISOString(),
    project: '/app',
    platform: 'ios',
    decision: 'here',
    reason: 'no remote machine is paired',
    buildMs: 240_000,
  };

  test('configured remote machines suppress the candidate', () => {
    expect(checkOffloadCandidate([cold, cold, cold], ['mini'], [peer], now)).toBeNull();
  });

  test('doctor reads retained placements and treats a failed peer lookup as no candidate', async () => {
    setExecutor({ runFileQuiet: () => null });
    const project = join(testHome, 'app');
    mkdirSync(project);
    writeFileSync(join(project, 'package.json'), JSON.stringify({ dependencies: { 'react-native': '*' } }));
    writeFileSync(
      statsFile(),
      JSON.stringify({ version: 1, machine: {}, projects: {}, placements: [cold, cold, cold] }),
    );
    const options = {
      host: 'darwin' as const,
      platform: 'ios' as const,
      now: () => now,
      concurrency: { maxBuilds: 0, maxDevices: 0 },
    };
    try {
      expect(
        (await runDoctor(project, { ...options, tailnetStatus: () => ({ Peer: { mini: peer } }) })).find(
          (entry) => entry.code === 'offload-candidate',
        ),
      ).toEqual({
        code: 'offload-candidate',
        level: 'note',
        title: 'Builds could run on another machine',
        detail: 'Cold builds averaged ~4 min over 3 builds this week.',
        fix: 'In Stim Desktop, open Settings > Connections > This machine uses > Add.',
      });
      expect(
        (
          await runDoctor(project, {
            ...options,
            tailnetStatus: () => {
              throw new Error('Tailscale unavailable');
            },
          })
        ).some((entry) => entry.code === 'offload-candidate'),
      ).toBe(false);
      writeFileSync(
        join(testHome, 'config.json'),
        JSON.stringify({ version: 1, projects: {}, remote: { machines: ['mini'] } }),
      );
      expect(
        (
          await runDoctor(project, {
            ...options,
            tailnetStatus: () => ({ Peer: { mini: peer } }),
          })
        ).some((entry) => entry.code === 'offload-candidate'),
      ).toBe(false);
    } finally {
      resetExecutor();
    }
  });
});

function seedRepo(prefix: string) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  const main = join(base, 'main');
  mkdirSync(main, { recursive: true });
  const git = (command: string) => execSync(command, { cwd: main, encoding: 'utf-8' }).trim();
  git('git init -q -b main');
  git('git config user.email test@example.com');
  git('git config user.name test');
  git('git config commit.gpgsign false');
  git('git config remote.origin.url ../origin.git');
  execFileSync('git', ['config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'], { cwd: main });
  writeFileSync(join(main, 'README.md'), 'seed\n');
  git('git add -A');
  git('git commit -q -m first');
  git('git commit -q --allow-empty -m second');
  const upstreamHead = git('git rev-parse HEAD');
  git(`git update-ref refs/remotes/origin/main ${upstreamHead}`);
  git('git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/main');
  const trackOrigin = (branch: string) => {
    git(`git config branch.${branch}.remote origin`);
    git(`git config branch.${branch}.merge refs/heads/main`);
  };
  trackOrigin('main');
  return { base, main, git, trackOrigin };
}

test(
  'an interrupted rebase is named instead of the dirty and detached remedies git would reject',
  { timeout: 30_000 },
  async () => {
    const { base, main, git } = seedRepo('stim-doctor-rebase-');
    try {
      writeFileSync(join(main, 'README.md'), 'theirs\n');
      git('git commit -q -am theirs');
      git('git checkout -q -b side HEAD~1');
      writeFileSync(join(main, 'README.md'), 'ours\n');
      git('git commit -q -am ours');
      expect(() => git('git rebase main')).toThrow(/rebase/);
      git('git worktree add -q -b task ../linked');

      const findings = await checkMainCheckout(main, { platform: 'ios' });
      expect(findings.map((entry) => entry.title)).toEqual(['The source checkout has a rebase in progress']);
      expect(findings[0]?.fix).toBe(`Finish it, or run \`git -C '${main}' rebase --abort\`.`);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  },
);

test('seed findings are reported from inside a linked worktree, about the source checkout', async () => {
  const { base, main, git } = seedRepo('stim-doctor-from-worktree-');
  try {
    writeFileSync(join(main, 'README.md'), 'edited\n');
    git('git worktree add -q -b task ../linked');

    writeFileSync(join(main, 'second.txt'), 'tracked\n');
    git('git add second.txt');
    expect((await checkMainCheckout(join(base, 'linked'), { platform: 'ios' })).map((entry) => entry.title)).toEqual([
      'The source checkout has 2 uncommitted tracked changes',
    ]);
    git('git rm -q --cached second.txt');
    rmSync(join(main, 'second.txt'));

    const findings = await checkMainCheckout(join(base, 'linked'), { platform: 'ios' });
    expect(findings.map((entry) => entry.title)).toEqual(['The source checkout has 1 uncommitted tracked change']);
    expect(findings[0]?.level).toBe('note');
    expect(findings[0]?.detail).toContain('stim worktree warm --refresh');
    expect(findings[0]?.detail).toContain('README.md');
    expect(findings[0]?.fix).toBe(
      `Commit the changes in the main checkout, then retry; or run plain \`stim worktree warm\`.`,
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('a detached source checkout is reported, and nothing compares its missing branch to the default', async () => {
  const { base, main, git } = seedRepo('stim-doctor-detached-');
  try {
    git('git checkout -q --detach HEAD~1');
    git('git worktree add -q -b task ../linked');

    const findings = await checkMainCheckout(main, { platform: 'ios' });
    expect(findings.map((entry) => entry.title)).toEqual(['The source checkout has a detached HEAD']);
    expect(findings[0]?.detail).toContain('there is no branch to fast-forward');
    expect(findings[0]?.fix).toBe(`Run \`git -C '${main}' checkout <branch>\`.`);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('a source checkout that is ahead of and behind its upstream is reported as diverged', async () => {
  const { base, main, git } = seedRepo('stim-doctor-diverged-');
  try {
    git('git checkout -q -B main HEAD~1');
    git('git commit -q --allow-empty -m local');
    git('git worktree add -q -b task ../linked');

    const findings = await checkMainCheckout(main, { platform: 'ios' });
    expect(findings.map((entry) => entry.title)).toEqual(['The source checkout has diverged from origin/main']);
    expect(findings[0]?.detail).toContain('main is 1 ahead of and 1 behind origin/main');
    expect(findings[0]?.detail).toContain('refuses rather than merging or resetting');
    expect(findings[0]?.fix).toBe('Rebase or merge main onto origin/main yourself.');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('worktree.defaultBranch outranks origin/HEAD, and neither resolving stays silent', async () => {
  const { base, main, git } = seedRepo('stim-doctor-default-branch-');
  try {
    git('git worktree add -q -b task ../linked');
    expect(await checkMainCheckout(main, { platform: 'ios' })).toEqual([]);

    writeFileSync(join(main, '.stim.json'), JSON.stringify({ worktree: { defaultBranch: 'release' } }));
    const configured = await checkMainCheckout(main, { platform: 'ios' });
    expect(configured.map((entry) => entry.title)).toEqual([
      'The source checkout is on main, not the default branch release',
    ]);
    expect(configured[0]?.detail).toContain("carries main's dependencies");
    expect(configured[0]?.fix).toContain(`git -C '${main}' checkout release`);

    rmSync(join(main, '.stim.json'));
    git('git symbolic-ref -d refs/remotes/origin/HEAD');
    git('git checkout -q -b feature');
    expect(await checkMainCheckout(main, { platform: 'ios' })).toEqual([]);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('doctor recognizes explicit-scheme build products but not an empty scheme directory', async () => {
  const project = join(testHome, 'project');
  mkdirSync(join(project, 'ios'), { recursive: true });
  mkdirSync(join(project, 'node_modules'));
  writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'app' }));
  const schemeDir = join(
    workspaceDerivedData(project),
    `scheme-${createHash('sha256').update('App Staging').digest('hex')}`,
  );
  mkdirSync(schemeDir, { recursive: true });
  const findings = () => checkMainCheckout(project, { platform: 'ios', brokenPods: [], upstream: null });
  expect((await findings()).some((finding) => finding.title.includes('iOS warm build output'))).toBe(true);
  mkdirSync(join(schemeDir, 'Build', 'Products'), { recursive: true });
  expect(await findings()).toEqual([]);
});

test('parseDoctorPlatform accepts the two native platforms and rejects other values', () => {
  expect(parseDoctorPlatform('ios')).toBe('ios');
  expect(parseDoctorPlatform('android')).toBe('android');
  expect(() => parseDoctorPlatform('web')).toThrow(/ios, android/);
});

test('Stim version comparison follows semver prerelease precedence', () => {
  expect(compareStimVersions('1.0.0-rc.14', '1.0.0-rc.15')).toBeLessThan(0);
  expect(compareStimVersions('1.0.0-rc.15', '1.0.0')).toBeLessThan(0);
  expect(compareStimVersions('2.0.0', '1.99.99')).toBeGreaterThan(0);
  expect(compareStimVersions('1.0.0-1', '1.0.0-alpha')).toBeLessThan(0);
  expect(compareStimVersions('1.0.0-A', '1.0.0-a')).toBeLessThan(0);
  expect(compareStimVersions('1.0.0-01', '1.0.0-1')).toBe(null);
  expect(parseStimVersionOutput('v1.2.3\n')).toBe('1.2.3');
  expect(parseStimVersionOutput('stim 1.2.3')).toBe(null);
});

test.skipIf(process.platform === 'win32')(
  'Stim installation inspection finds a shadowed older executable and deduplicates real paths (POSIX executable stubs; skipped on win32)',
  async () => {
    const root = mkdtempSync(join(tmpdir(), 'stim-doctor-versions-'));
    const oldBin = join(root, 'old');
    const newBin = join(root, 'new');
    const aliasBin = join(root, 'alias');
    mkdirSync(oldBin);
    mkdirSync(newBin);
    mkdirSync(aliasBin);
    writeFileSync(join(oldBin, 'stim'), '#!/bin/sh\nprintf "1.0.0-rc.14\\n"\n');
    writeFileSync(join(newBin, 'stim'), '#!/bin/sh\nprintf "1.0.0-rc.15\\n"\n');
    chmodSync(join(oldBin, 'stim'), 0o755);
    chmodSync(join(newBin, 'stim'), 0o755);
    symlinkSync(join(newBin, 'stim'), join(aliasBin, 'stim'));
    try {
      const report = await inspectStimVersions('1.0.0-rc.15', {
        pathValue: [oldBin, newBin, aliasBin].join(delimiter),
        runningPath: join(newBin, 'stim'),
      });
      expect(report.resolved).toMatchObject({ path: join(oldBin, 'stim'), version: '1.0.0-rc.14' });
      expect(report.installations).toHaveLength(2);
      expect(report.versions).toEqual(['1.0.0-rc.15', '1.0.0-rc.14']);
      expect(report.highestVersion).toBe('1.0.0-rc.15');
      expect(report.resolvedIsOlder).toBe(true);
      expect(shadowedStimFinding(report)).toMatchObject({
        level: 'cost',
        title: 'The Stim resolved from PATH is older than another installation',
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test('Stim installation probes share one timeout window', async () => {
  const root = mkdtempSync(join(tmpdir(), 'stim-doctor-version-timeout-'));
  const first = join(root, 'first');
  const second = join(root, 'second');
  mkdirSync(first);
  mkdirSync(second);
  for (const directory of [first, second]) {
    writeFileSync(join(directory, 'stim'), "#!/bin/sh\ntrap '' TERM\nsleep 1\n");
    chmodSync(join(directory, 'stim'), 0o755);
  }
  try {
    const startedAt = Date.now();
    const report = await inspectStimVersions('1.0.0-rc.15', {
      pathValue: [first, second].join(delimiter),
      probeTimeoutMs: 50,
    });
    expect(Date.now() - startedAt).toBeLessThan(1500);
    expect(report.installations.map((entry) => entry.version)).toEqual([null, null]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('checkMainCheckout runs its expensive probes only when their preconditions hold', async () => {
  const project = mkdtempSync(join(tmpdir(), 'stim-doctor-probe-gate-'));
  const calls: string[][] = [];
  setExecutor({
    runFileQuiet: () => null,
    runFileAsync: async (file: string, args: string[] = []) => {
      if (file === 'git') throw new Error('Not a repository');
      calls.push([file, ...args]);
      return '';
    },
    spawn: () => {},
  });
  try {
    writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'app' }));
    writeFileSync(join(project, 'pnpm-lock.yaml'), 'lockfileVersion: 9\n');
    mkdirSync(join(project, 'node_modules'));
    mkdirSync(join(project, 'ios'), { recursive: true });
    writeFileSync(join(project, 'ios', 'Podfile.lock'), 'pods\n');

    await checkMainCheckout(project, { upstream: null });
    expect(calls.some(([file]) => file === 'npm')).toBe(false);
    expect(calls.some(([file]) => file === 'find')).toBe(false);

    rmSync(join(project, 'pnpm-lock.yaml'));
    writeFileSync(join(project, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3 }));
    mkdirSync(join(project, 'ios', 'Pods'), { recursive: true });
    writeFileSync(join(project, 'ios', 'Pods', 'Manifest.lock'), 'pods\n');
    calls.length = 0;

    await checkMainCheckout(project, { upstream: null });
    expect(calls.filter(([file]) => file === 'npm').map((call) => call.slice(1, 4))).toEqual([
      ['ls', '--all', '--json'],
    ]);
    expect(calls.some(([file, ...args]) => file === 'find' && args.includes(join(project, 'ios', 'Pods')))).toBe(true);
  } finally {
    resetExecutor();
    rmSync(project, { recursive: true, force: true });
  }
});

test('the CocoaPods remedy uses bundler only when the lockfile resolves cocoapods (#137)', async () => {
  const project = mkdtempSync(join(tmpdir(), 'stim-doctor-source-gemfile-'));
  try {
    mkdirSync(join(project, 'ios'), { recursive: true });
    writeFileSync(join(project, 'ios', 'Podfile.lock'), 'pods\n');
    writeFileSync(join(project, 'Gemfile'), "gem 'fastlane'\n");
    writeFileSync(join(project, 'Gemfile.lock'), 'GEM\n  specs:\n    fastlane (2.219.0)\n');

    const fastlane = (await checkMainCheckout(project, { brokenPods: [], upstream: null })).find((f) =>
      /CocoaPods state/.test(f.title),
    );
    expect(fastlane?.fix).toMatch(/&& pod install/);
    expect(fastlane?.fix).not.toMatch(/bundle exec/);

    writeFileSync(join(project, 'Gemfile.lock'), 'GEM\n  specs:\n    cocoapods (1.15.2)\n');
    const pinned = (await checkMainCheckout(project, { brokenPods: [], upstream: null })).find((f) =>
      /CocoaPods state/.test(f.title),
    );
    expect(pinned?.fix).toMatch(/bundle exec pod install/);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test('checkMainCheckout reports stale dependencies and the locally known upstream gap', async () => {
  const project = mkdtempSync(join(tmpdir(), 'stim-doctor-source-stale-'));
  try {
    writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'app' }));
    writeFileSync(join(project, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3 }));
    mkdirSync(join(project, 'node_modules'), { recursive: true });

    const findings = await checkMainCheckout(project, {
      npmTreeValid: false,
      upstream: { name: 'origin/main', ahead: 0, behind: 2 },
      linkedWorktrees: true,
    });
    expect(findings.some((finding) => /dependency tree is stale/.test(finding.title))).toBe(true);
    expect(findings.some((finding) => /2 commits behind origin\/main/.test(finding.title))).toBe(true);
    expect(findings.find((finding) => /behind/.test(finding.title))?.detail).toMatch(/locally known/);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test('buildCacheProvider at the top level on SDK 53 is reported as a silent no-op', () => {
  const f = checkBuildCacheProvider({ expo: { buildCacheProvider: './p.js' } }, 53);
  assert(f);
  expect(f.level).toBe('cost');
  expect(f.detail).toMatch(/ignored in silence/);
});

test('compilation cache is not flagged at all on an Xcode that does not have it', () => {
  expect(checkCompilationCache("config.build_settings['COMPILATION_CACHE_ENABLE_CACHING'] = 'YES'", 15)).toBe(null);
});

test('a Podfile that enables no compilation caching is reported as nothing at all', () => {
  for (const xcode of [26, 27, null]) {
    expect(checkCompilationCache('post_install do |installer|\nend\n', xcode)).toBe(null);
  }
  expect(checkCompilationCache(null, 26)).toBe(null);
});

test('compilation cache with an explicit CAS path is reported as nothing', () => {
  const src = "COMPILATION_CACHE_ENABLE_CACHING = 'YES'\nCOMPILATION_CACHE_CAS_PATH = '/x'";
  expect(checkCompilationCache(src, 26)).toBe(null);
});

test('a project with no ccache is reported as nothing, with or without caching in the Podfile', () => {
  expect(checkCcacheConflict("COMPILATION_CACHE_ENABLE_CACHING = 'YES'", { 'apple.ccacheEnabled': 'false' })).toBe(
    null,
  );
  expect(checkCcacheConflict('post_install', null)).toBe(null);
  expect(checkCcacheConflict(null, { 'apple.ccacheEnabled': 'true' })).toBe(null);
});

test('ccache absent on Linux names apt and no Homebrew path', () => {
  const f = checkCcacheInstalled(false, 'linux');
  assert(f);
  expect(f.fix).toMatch(/^sudo apt install ccache, then/);
  expect(f.fix).not.toMatch(/brew|homebrew/i);
});

test('the ccache finding belongs to the Android group and is filtered out by --platform ios', async () => {
  const project = mkdtempSync(join(tmpdir(), 'stim-doc-ccache-platform-'));
  try {
    writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'x' }));
    mkdirSync(join(project, 'android'), { recursive: true });
    const options = { concurrency: { maxBuilds: 0, maxDevices: 0 }, lookupCcache: () => false };
    const android = await runDoctor(project, { ...options, platform: 'android' as const });
    const ios = await runDoctor(project, { ...options, platform: 'ios' as const });
    expect(android.some((f) => /ccache is not on PATH/.test(f.title))).toBe(true);
    expect(ios.some((f) => /ccache is not on PATH/.test(f.title))).toBe(false);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test('a missing Chrome is a finding only for a project that renders on the web', async () => {
  const project = mkdtempSync(join(tmpdir(), 'stim-doc-chrome-'));
  try {
    writeFileSync(join(project, 'package.json'), JSON.stringify({ dependencies: { expo: '*' } }));
    const options = { concurrency: { maxBuilds: 0, maxDevices: 0 }, lookupChrome: () => null };
    const chromeFinding = (findings: { title: string }[]) => findings.some((f) => /No Chrome/.test(f.title));
    expect(chromeFinding(await runDoctor(project, options))).toBe(false);
    writeFileSync(join(project, 'app.json'), JSON.stringify({ expo: { platforms: ['ios', 'web'] } }));
    expect(chromeFinding(await runDoctor(project, options))).toBe(true);
    expect(chromeFinding(await runDoctor(project, { ...options, platform: 'ios' }))).toBe(false);
    expect(chromeFinding(await runDoctor(project, { ...options, lookupChrome: () => '/Applications/Chrome' }))).toBe(
      false,
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test('Android doctor skips iOS architecture metadata and findings', async () => {
  const project = mkdtempSync(join(tmpdir(), 'stim-doc-architectures-platform-'));
  try {
    mkdirSync(join(project, 'ios', 'App.xcodeproj'), { recursive: true });
    writeFileSync(join(project, 'package.json'), JSON.stringify({ dependencies: { 'react-native': '*' } }));
    const queries: string[] = [];
    setExecutor({
      runFileQuiet: () => null,
      runFile(file: string, args: string[]) {
        queries.push(file);
        if (args.some((arg) => arg.endsWith('fingerprint-precompute.mjs'))) return '[]';
        return '';
      },
    });
    const options = { concurrency: { maxBuilds: 0, maxDevices: 0 }, lookupCcache: () => true };
    const doctor = reactNativeProjectDoctor(project);
    const inspect = async (platform: 'ios' | 'android') => {
      const { context } = await inspectDoctor(project, { ...options, host: 'darwin', platform });
      return await doctor.inspectAsync?.(context);
    };
    expect((await inspect('android'))?.some((f) => f.code?.startsWith('ios-debug-architectures'))).toBe(false);
    expect(queries).not.toContain('xcodebuild');
    expect((await inspect('ios'))?.some((f) => f.code === 'ios-debug-architectures-unknown')).toBe(true);
    expect(queries).toContain('xcodebuild');
    queries.length = 0;
    const { context } = await inspectDoctor(project, {
      ...options,
      host: 'darwin',
      platform: 'ios',
      machineSettings: {
        settings: {},
        layers: [],
        corrupt: { level: 'note', title: 'Invalid settings', detail: 'Settings cannot be read', fix: null },
      },
    });
    expect((await doctor.inspectAsync?.(context))?.some((f) => f.code?.startsWith('ios-debug-architectures'))).toBe(
      false,
    );
    expect(queries).not.toContain('xcodebuild');
  } finally {
    resetExecutor();
    rmSync(project, { recursive: true, force: true });
  }
});

test('a linked worktree is told when the source checkout built another React Native flavor', async () => {
  const { base, main, git } = seedRepo('stim-doctor-pods-flavor-');
  try {
    const linked = join(base, 'linked');
    git(`git worktree add -q -b feature ${linked}`);
    const cores = (project: string, configuration: string) => {
      const pod = join(project, 'ios', 'Pods', 'React-Core-prebuilt');
      mkdirSync(pod, { recursive: true });
      writeFileSync(join(pod, '.last_build_configuration'), configuration);
    };
    for (const project of [main, linked]) {
      writeFileSync(join(project, 'package.json'), JSON.stringify({ dependencies: { 'react-native': '*' } }));
      cores(project, 'Release');
    }
    const inspect = async (project: string, options: DoctorInspectionOptions = {}) => {
      const { context } = await inspectDoctor(project, {
        concurrency: { maxBuilds: 0, maxDevices: 0 },
        host: 'darwin',
        ...options,
      });
      return ((await reactNativeProjectDoctor(project).inspectAsync?.(context)) ?? []).filter(
        (finding) => finding.code === 'ios-pods-flavor',
      );
    };
    expect(await inspect(linked)).toHaveLength(1);
    expect(await inspect(main)).toEqual([]);
    expect(await inspect(linked, { platform: 'android' })).toEqual([]);
    cores(main, 'Debug');
    expect(await inspect(linked)).toEqual([]);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}, 30_000);

test('parseCmakeCacheLauncher reads the launcher a configure wrote into CMakeCache.txt', () => {
  const cache = [
    '//Compiler launcher for CXX.',
    'CMAKE_CXX_COMPILER_LAUNCHER:STRING=/opt/homebrew/bin/ccache',
    'CMAKE_BUILD_TYPE:STRING=Debug',
  ].join('\n');
  expect(parseCmakeCacheLauncher(cache)).toBe('/opt/homebrew/bin/ccache');
  expect(parseCmakeCacheLauncher('CMAKE_CXX_COMPILER_LAUNCHER:STRING=')).toBe(null);
  expect(parseCmakeCacheLauncher('CMAKE_BUILD_TYPE:STRING=Debug')).toBe(null);
  expect(parseCmakeCacheLauncher(null)).toBe(null);
});

test('runDoctor reads the real .cxx of an Android project and reports it only for Android', async () => {
  const project = mkdtempSync(join(tmpdir(), 'stim-doc-cxx-'));
  try {
    writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'x' }));
    const abiDir = join(project, 'android', 'app', '.cxx', 'Debug', '3q1r2w4t', 'arm64-v8a');
    mkdirSync(abiDir, { recursive: true });
    writeFileSync(join(abiDir, 'CMakeCache.txt'), 'CMAKE_BUILD_TYPE:STRING=Debug\n');
    const options = { concurrency: { maxBuilds: 0, maxDevices: 0 }, lookupCcache: () => true };
    const android = await runDoctor(project, { ...options, platform: 'android' as const });
    const ios = await runDoctor(project, { ...options, platform: 'ios' as const });
    expect(android.some((f) => /predates/.test(f.title))).toBe(true);
    expect(ios.some((f) => /predates/.test(f.title))).toBe(false);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test('an iOS-only checkout is not told about the Android C++ cache', async () => {
  const project = mkdtempSync(join(tmpdir(), 'stim-doc-noandroid-'));
  try {
    writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'x' }));
    const findings = await runDoctor(project, {
      concurrency: { maxBuilds: 0, maxDevices: 0 },
      lookupCcache: () => false,
    });
    expect(findings.some((f) => /ccache is not on PATH/.test(f.title))).toBe(false);
    expect(
      (
        await runDoctor(project, {
          concurrency: { maxBuilds: 0, maxDevices: 0 },
          lookupCcache: () => false,
          platform: 'android' as const,
        })
      ).some((f) => /ccache is not on PATH/.test(f.title)),
    ).toBe(true);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== 'darwin')(
  'a project under /tmp is warned about when doctor checks Android, through either spelling, and one elsewhere is not',
  async () => {
    const project = mkdtempSync('/tmp/stim-doc-tmp-');
    const outside = mkdtempSync('/private/var/tmp/stim-doc-tmp-');
    try {
      writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'x' }));
      const options = { concurrency: { maxBuilds: 0, maxDevices: 0 }, lookupCcache: () => true };
      const underTmp = (findings: Finding[]) => findings.find((f) => f.code === 'android-project-under-tmp');
      expect(underTmp(await runDoctor(project, { ...options, platform: 'android' }))).toMatchObject({
        level: 'cost',
        detail: expect.stringContaining(realpathSync(project)),
      });
      expect(underTmp(await runDoctor(realpathSync(project), { ...options, platform: 'android' }))).toBeDefined();
      expect(underTmp(await runDoctor(project, { ...options, platform: 'ios' }))).toBeUndefined();
      expect(underTmp(await runDoctor(project, options))).toBeUndefined();
      writeFileSync(join(project, 'package.json'), JSON.stringify({ dependencies: { expo: '~57.0.0' } }));
      writeFileSync(join(project, 'app.json'), JSON.stringify({ expo: { name: 'fixture' } }));
      expect(underTmp(await runDoctor(project, options))).toBeDefined();
      writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'x' }));
      rmSync(join(project, 'app.json'));
      mkdirSync(join(project, 'android'));
      expect(underTmp(await runDoctor(project, options))).toBeDefined();
      mkdirSync(join(outside, 'android'));
      expect(underTmp(await runDoctor(outside, { ...options, platform: 'android' }))).toBeUndefined();
    } finally {
      rmSync(project, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  },
);

test.each(['ios', 'android'] as const)('doctor does not require an Expo dev client for %s', async (platform) => {
  const project = mkdtempSync(join(tmpdir(), 'stim-doc-expo-native-'));
  try {
    writeFileSync(
      join(project, 'package.json'),
      JSON.stringify({ dependencies: { expo: '~57.0.0', 'react-native': '0.86.3' } }),
    );
    writeFileSync(join(project, 'package-lock.json'), '{}');
    writeFileSync(join(project, 'app.json'), JSON.stringify({ expo: { name: 'fixture' } }));
    mkdirSync(join(project, 'ios'));
    writeFileSync(join(project, 'ios', 'Podfile.lock'), 'pods\n');
    mkdirSync(join(project, 'android'));
    const findings = await runProjectDoctor(project, {
      host: 'darwin',
      platform,
      concurrency: { maxBuilds: 0, maxDevices: 0 },
      lookupCcache: () => false,
    });
    expect(JSON.stringify(findings)).not.toContain('expo-dev-client');
    expect(findings.some((finding) => finding.title.includes('no installed dependencies'))).toBe(true);
    expect(findings.some((finding) => finding.title.includes('CocoaPods state is missing'))).toBe(platform === 'ios');
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test('an app.json that is not an object leaves app.config.ts to be reported as unchecked', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stim-doctor-'));
  try {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { expo: '~57.0.0' } }));
    writeFileSync(join(dir, 'app.json'), '[]');
    writeFileSync(
      join(dir, 'app.config.ts'),
      "import type { ExpoConfig } from 'expo/config';\nexport default (): ExpoConfig => ({ name: 'x', slug: 'x' });\n",
    );
    const findings = await runDoctor(dir, { concurrency: { maxBuilds: 0, maxDevices: 0 }, lookupCcache: () => false });
    expect(findings.map((f) => f.title)).toContain('Cannot check the build cache provider in app.config.ts');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('no config at all and no dynamic config stays silent', () => {
  expect(checkBuildCacheProvider(null, 57, true, null)).toBe(null);
});

test('a cacheStores set inside an if is a note for the same reason', () => {
  const source = 'if (process.env.SHARED) {\n  config.cacheStores = [new FileStore({})];\n}\n';
  const f = checkMetroCache(source);
  assert(f);
  expect(f.level).toBe('note');
});

test('an ordinary config built on expo/metro-config with no cacheStores is silent too', () => {
  expect(checkMetroCache("module.exports = require('expo/metro-config').getDefaultConfig(__dirname);")).toBe(null);
  expect(
    checkMetroCache(
      "const base = require('@acme/metro');\nbase.cacheStores = [new FileStore({ root: '/x' })];\nmodule.exports = base;",
    ),
  ).toBe(null);
});

test('a project with no EAS provider is not asked about EAS at all', () => {
  let asked = false;
  const f = checkEasAuth({
    provider: { plugin: './local.js' },
    auth: () => {
      asked = true;
    },
  } as unknown as Parameters<typeof checkEasAuth>[0]);
  expect(f).toBe(null);
  expect(asked).toBe(false);
});

test('the EAS provider with no eas-cli anywhere is a cost, with an install remedy', () => {
  const f = checkEasAuth({
    provider: 'eas',
    auth: { failed: true, code: 'no-cli', reason: 'no `eas` executable', remedy: 'Install eas-cli.' },
  });
  assert(f);
  expect(f.level).toBe('cost');
  expect(f.title).toMatch(/eas-cli/);
  expect(f.fix).toMatch(/Install eas-cli/);
});

test('a session on an account that does not cover the owner is a NOTE naming both', () => {
  const f = checkEasAuth({
    provider: 'eas',
    owner: 'th3rd-wave',
    auth: {
      failed: true,
      code: 'wrong-account',
      account: 'janic',
      accounts: ['janic'],
      owner: 'th3rd-wave',
      remedy: 'Run `eas login` as a member of th3rd-wave.',
    },
  });
  assert(f);
  expect(f.level).toBe('note');
  expect(f.title).toMatch(/janic/);
  expect(f.title).toMatch(/th3rd-wave/);
  expect(f.detail).toMatch(/not a hard failure|may be incomplete|cannot be read/i);
});

test('an unestablished session is a note about the check, not an accusation', () => {
  const f = checkEasAuth({ provider: 'eas', auth: { unknown: 'eas whoami timed out after 15000ms' } });
  assert(f);
  expect(f.level).toBe('note');
  expect(f.detail).toMatch(/timed out/);
  expect(!/not logged in/i.test(f.title)).toBeTruthy();
});

test('runDoctor probes the session only for an EAS project, and passes it the owner', async () => {
  const probes: { projectRoot: string; owner?: string | null }[] = [];
  const auth = (args: { projectRoot: string; owner?: string | null }): EasAuthResult => {
    probes.push(args);
    return { ok: true, account: 'janic', accounts: ['janic'] };
  };

  const easProject = mkdtempSync(join(tmpdir(), 'stim-doctor-'));
  writeFileSync(join(easProject, 'package.json'), JSON.stringify({ dependencies: { expo: '~57.0.0' } }));
  writeFileSync(
    join(easProject, 'app.json'),
    JSON.stringify({ expo: { owner: 'th3rd-wave', buildCacheProvider: 'eas' } }),
  );
  await runDoctor(easProject, { easAuth: auth });
  expect(probes.length).toBe(1);
  expect(probes[0]?.projectRoot).toBe(easProject);
  expect(probes[0]?.owner).toBe('th3rd-wave');

  const otherProject = mkdtempSync(join(tmpdir(), 'stim-doctor-'));
  writeFileSync(join(otherProject, 'package.json'), JSON.stringify({ dependencies: { expo: '~57.0.0' } }));
  writeFileSync(
    join(otherProject, 'app.json'),
    JSON.stringify({ expo: { buildCacheProvider: { plugin: '@stim-cli/expo-build-cache' } } }),
  );
  await runDoctor(otherProject, { easAuth: auth });
  expect(probes.length).toBe(1);

  rmSync(easProject, { recursive: true, force: true });
  rmSync(otherProject, { recursive: true, force: true });
});

test('the EAS finding reaches the report runDoctor returns', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'stim-doctor-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { expo: '~57.0.0' } }));
  writeFileSync(join(dir, 'app.json'), JSON.stringify({ expo: { buildCacheProvider: 'eas' } }));
  const findings = await runDoctor(dir, {
    easAuth: () => ({ failed: true, code: 'logged-out', remedy: 'Run `eas login` (or set EXPO_TOKEN).' }),
  });
  expect(findings.some((f) => /EAS/.test(f.title) && f.level === 'cost')).toBeTruthy();
  rmSync(dir, { recursive: true, force: true });
});

function writeMarkerScript(file: string, marker: string, output: string, exitCode = 0) {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\necho ${JSON.stringify(output)}\nexit ${exitCode}\n`);
  chmodSync(file, 0o755);
}

function writeProjectEasCli(project: string, marker: string, version: string) {
  const cli = join(project, 'node_modules', 'eas-cli');
  mkdirSync(cli, { recursive: true });
  writeFileSync(join(cli, 'package.json'), JSON.stringify({ name: 'eas-cli', version, bin: { eas: 'bin/run' } }));
  writeMarkerScript(join(cli, 'bin', 'run'), marker, 'eas-cli/99.0.0 darwin-arm64 node-v22.22.2');
  writeMarkerScript(join(project, 'node_modules', '.bin', 'eas'), marker, 'eas-cli/99.0.0 darwin-arm64 node-v22.22.2');
}

test.skipIf(process.platform === 'win32')(
  'doctor reads the project eas-cli version from its package.json without running it',
  async () => {
    const project = realpathSync(mkdtempSync(join(tmpdir(), 'stim-doctor-eas-version-')));
    const marker = join(project, 'ran');
    try {
      writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'x' }));
      writeFileSync(join(project, 'eas.json'), '{}');
      writeProjectEasCli(project, marker, '18.0.3');
      const findings = await runDoctor(project, { lookupEasCli: () => true });
      expect(findings.map((f) => f.title)).toContain('eas-cli 18.0.3 cannot download EAS builds for --eas-profile');
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  },
);

const EAS_SESSION_UNCHECKED =
  'Did not check the EAS session: doctor runs only an eas-cli it can place outside the repository';

test.skipIf(process.platform === 'win32')(
  'doctor runs eas whoami only with an eas on PATH outside the repository',
  async () => {
    const project = realpathSync(mkdtempSync(join(tmpdir(), 'stim-doctor-eas-whoami-')));
    const global = realpathSync(mkdtempSync(join(tmpdir(), 'stim-doctor-eas-global-')));
    const marker = join(project, 'ran');
    const globalMarker = join(global, 'ran');
    const path = process.env.PATH;
    const pathWithoutEas = (path ?? '').split(delimiter).filter((dir) => dir && !existsSync(join(dir, 'eas')));
    try {
      execSync('git init -q', { cwd: project });
      writeFileSync(join(project, 'package.json'), JSON.stringify({ dependencies: { expo: '~57.0.0' } }));
      writeFileSync(join(project, 'app.json'), JSON.stringify({ expo: { buildCacheProvider: 'eas' } }));
      writeProjectEasCli(project, marker, '18.9.0');
      process.env.PATH = [join(project, 'node_modules', '.bin'), ...pathWithoutEas].join(delimiter);

      const projectOnly = (await runDoctor(project)).find((f) => /EAS session/.test(f.title));
      expect(projectOnly?.title).toBe(EAS_SESSION_UNCHECKED);
      expect(existsSync(marker)).toBe(false);

      writeMarkerScript(join(global, 'eas'), globalMarker, 'Not logged in', 1);
      process.env.PATH = [join(global), join(project, 'node_modules', '.bin'), ...pathWithoutEas].join(delimiter);
      const findings = await runDoctor(project);
      expect(findings.map((f) => f.title)).toContain('Not logged in to EAS, so the shared build cache never answers');
      expect(existsSync(globalMarker)).toBe(true);
      expect(existsSync(marker)).toBe(false);
    } finally {
      process.env.PATH = path;
      rmSync(project, { recursive: true, force: true });
      rmSync(global, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform === 'win32')(
  'doctor never runs a PATH eas it cannot place outside the repository',
  async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'stim-doctor-eas-placement-')));
    const marker = join(base, 'ran');
    const path = process.env.PATH;
    const pathWithoutEas = (path ?? '').split(delimiter).filter((dir) => dir && !existsSync(join(dir, 'eas')));
    const unchecked = async (project: string, binDir: string) => {
      process.env.PATH = [binDir, ...pathWithoutEas].join(delimiter);
      return (await runDoctor(project)).find((f) => /EAS session/.test(f.title))?.title;
    };
    try {
      const workspace = join(base, 'workspace');
      const app = join(workspace, 'apps', 'mobile');
      mkdirSync(app, { recursive: true });
      writeFileSync(join(app, 'package.json'), JSON.stringify({ dependencies: { expo: '~57.0.0' } }));
      writeFileSync(join(app, 'app.json'), JSON.stringify({ expo: { buildCacheProvider: 'eas' } }));
      writeMarkerScript(join(workspace, 'node_modules', '.bin', 'eas'), marker, 'janic');
      expect(await unchecked(app, join(workspace, 'node_modules', '.bin'))).toBe(EAS_SESSION_UNCHECKED);
      expect(existsSync(marker)).toBe(false);

      execSync('git init -q', { cwd: app });
      expect(await unchecked(app, join(workspace, 'node_modules', '.bin'))).toBe(EAS_SESSION_UNCHECKED);
      expect(existsSync(marker)).toBe(false);

      const outside = join(base, 'outside', 'eas');
      writeMarkerScript(outside, marker, 'janic');
      mkdirSync(join(app, 'tools'));
      symlinkSync(outside, join(app, 'tools', 'eas'));
      expect(await unchecked(app, join(app, 'tools'))).toBe(EAS_SESSION_UNCHECKED);
      expect(existsSync(marker)).toBe(false);
    } finally {
      process.env.PATH = path;
      rmSync(base, { recursive: true, force: true });
    }
  },
);

test.each(['buildCache', 'remoteBuildCache'])('doctor skips EAS auth when %s is disabled', async (setting) => {
  const dir = mkdtempSync(join(tmpdir(), 'stim-doctor-'));
  try {
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { expo: '~57.0.0' } }));
    writeFileSync(join(dir, 'app.json'), JSON.stringify({ expo: { buildCacheProvider: 'eas' } }));
    writeFileSync(join(dir, '.stim.json'), JSON.stringify({ optimizations: { [setting]: false } }));
    const auth = vi.fn<() => EasAuthResult>(() => ({ failed: true, code: 'logged-out', remedy: 'Run eas login.' }));
    const findings = await runDoctor(dir, { easAuth: auth });
    expect(auth).not.toHaveBeenCalled();
    expect(findings.some((finding) => /EAS/.test(finding.title))).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checkConcurrency echoes the caps and the current live count when set', () => {
  const f = checkConcurrency({ maxBuilds: 2, maxDevices: 3, liveDevices: 1, activeBuilds: 0 });
  assert(f);
  expect(f.level).toBe('note');
  expect(f.detail).toMatch(/maxBuilds 2/);
  expect(f.detail).toMatch(/maxDevices 3/);
  expect(f.detail).toMatch(/1 /);
});

test('checkConcurrency reports a per-platform cap on its own and states how it combines with maxDevices', () => {
  const f = checkConcurrency({ platformMax: { ios: 2, android: 0, macos: 1 } });
  assert(f);
  expect(f.detail).toMatch(/maxDevices unlimited, maxIosDevices 2, maxMacosApps 1\./);
  expect(f.detail).not.toMatch(/maxAndroidDevices/);
  expect(f.detail).toMatch(/must also fit maxDevices/);
});

test('checkConcurrency says the live count is unknown, and why, instead of reporting zero', () => {
  const f = checkConcurrency({
    maxDevices: 3,
    liveDevices: { unknown: 'Command timed out after 30000ms: xcrun simctl list devices --json' },
  });
  assert(f);
  expect(f.detail).toMatch(/number of booted Stim devices is unknown \(Command timed out/);
  expect(f.detail).not.toMatch(/0 Stim device/);
});

describe('a directory that is not an app', () => {
  let home: string;
  let project: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'stim-doc-home-'));
    process.env.STIM_HOME = home;
    project = mkdtempSync(join(tmpdir(), 'stim-doc-app-'));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
    delete process.env.STIM_HOME;
  });

  const findings = async () => await runDoctor(project, { concurrency: () => ({ maxBuilds: 0, maxDevices: 0 }) });

  test('runDoctor reports a package.json that depends on neither react-native nor expo', async () => {
    writeFileSync(
      join(project, 'package.json'),
      JSON.stringify({ name: 'monorepo', devDependencies: { vitest: '5' } }),
    );
    const reported = (await findings()).find((f) => /not a React Native or Expo app/.test(f.title));
    assert(reported);
    expect(reported.level).toBe('cost');
    expect(reported.code).toBe('not-an-app');
    expect(reported.detail).toContain(join(project, 'package.json'));
    expect(reported.detail).toMatch(/STIM_NO_PROJECT/);
    expect(reported.fix).toMatch(/app directory/);
  });

  test('runDoctor reports a package.json that does not parse as its own finding', async () => {
    writeFileSync(join(project, 'package.json'), '{ "name": "app", "dependencies": { "react-native": "0.81.0"');
    const reported = (await findings()).find((f) => /does not parse/.test(f.title));
    assert(reported);
    expect(reported.level).toBe('cost');
    expect(reported.detail).toContain(join(project, 'package.json'));
    expect(reported.detail).not.toMatch(/neither react-native nor expo/);
    expect(reported.fix).toMatch(/Fix the JSON/);
    expect((await findings()).some((f) => /not a React Native or Expo app/.test(f.title))).toBe(false);
  });

  test('runDoctor stays silent when the package.json depends on react-native', async () => {
    writeFileSync(join(project, 'package.json'), JSON.stringify({ dependencies: { 'react-native': '0.81.0' } }));
    expect((await findings()).some((f) => /not a React Native or Expo app/.test(f.title))).toBe(false);
  });
});

test('doctor notes an app whose sources carry no readiness marker until the entry file logs one', async () => {
  const project = mkdtempSync(join(tmpdir(), 'stim-doc-readiness-'));
  try {
    writeFileSync(
      join(project, 'package.json'),
      JSON.stringify({ main: 'index.js', dependencies: { 'react-native': '0.81.0' } }),
    );
    writeFileSync(join(project, 'index.js'), "AppRegistry.registerComponent('main', () => App);\n");
    mkdirSync(join(project, 'node_modules', 'some-lib'), { recursive: true });
    writeFileSync(join(project, 'node_modules', 'some-lib', 'index.js'), "console.info('[stim:readiness] pending');\n");
    const options = { concurrency: () => ({ maxBuilds: 0, maxDevices: 0 }) };
    const missing = (await runDoctor(project, options)).find((f) => f.code === 'readiness-markers-missing');
    assert(missing);
    expect(missing.level).toBe('note');
    expect(missing.fix).toContain('stim guide lifecycle readiness');

    writeFileSync(
      join(project, 'index.js'),
      "if (__DEV__) console.info('[stim:readiness] pending');\nAppRegistry.registerComponent('main', () => App);\n",
    );
    expect((await runDoctor(project, options)).some((f) => f.code === 'readiness-markers-missing')).toBe(false);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test('runDoctor stays silent about concurrency when nothing is set', async () => {
  const project = mkdtempSync(join(tmpdir(), 'stim-doc-conc-'));
  writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'x' }));
  const findings = await runDoctor(project, { concurrency: () => ({ maxBuilds: 0, maxDevices: 0 }) });
  expect(!findings.some((f) => /concurrency/i.test(f.title))).toBeTruthy();
  rmSync(project, { recursive: true, force: true });
});

test('runDoctor emits one concurrency note when a limit is set', async () => {
  const project = mkdtempSync(join(tmpdir(), 'stim-doc-conc2-'));
  writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'x' }));
  const findings = await runDoctor(project, {
    concurrency: () => ({ maxBuilds: 1, maxDevices: 2 }),
    liveDevices: () => 0,
    activeBuilds: () => 0,
  });
  const notes = findings.filter((f) => /concurrency/i.test(f.title));
  expect(notes.length).toBe(1);
  rmSync(project, { recursive: true, force: true });
});

test('a Mac with no signing identity is pointed at stim device provision ios for phone builds', () => {
  expect(checkDeviceSigning([])).toMatchObject({
    level: 'note',
    fix: expect.stringContaining('stim device provision ios'),
  });
  expect(checkDeviceSigning([{ sha1: 'A'.repeat(40), name: 'Apple Development: Jane (TEAMID5678)' }])).toBeNull();
  expect(checkDeviceSigning(null)).toMatchObject({ title: 'Could not list code signing identities' });
});

test('the signing note applies only to workspaces that build for a phone or set phone settings', () => {
  expect(deviceWorkflowPlausible(null, {})).toBe(false);
  const built = (options: Record<string, unknown>) => ({
    lastIosBuild: { platform: 'ios', cacheKey: buildCacheKey('ios', 'abc123', options) },
  });
  expect(deviceWorkflowPlausible(built({ isSimulator: true, arch: 'arm64', scheme: 'App' }), {})).toBe(false);
  for (const options of [
    { isSimulator: false },
    { isSimulator: false, scheme: 'App' },
    { isSimulator: false, buildProfile: 'dev' },
    { isSimulator: false, configuration: 'Release', buildProfile: 'dev', scheme: 'App' },
  ])
    expect(deviceWorkflowPlausible(built(options), {})).toBe(true);
  expect(deviceWorkflowPlausible(null, { ios: { lanHost: '192.168.1.42' } })).toBe(true);
});

test('checkSimSlim reports an invalid profile and nothing otherwise', () => {
  expect(checkSimSlim()).toBeNull();
  const invalid = checkSimSlim({ profileError: 'missing profile.json' });
  assert(invalid);
  expect(invalid.title).toMatch(/invalid/i);
  expect(invalid.detail).toMatch(/missing profile/);
});

test('runDoctor reports observed local iOS memory pressure without applying SimSlim', async () => {
  const project = mkdtempSync(join(tmpdir(), 'stim-doctor-memory-'));
  try {
    writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'x' }));
    const memoryPressure = vi.fn<() => 'critical'>(() => 'critical');
    const options = { concurrency: { maxBuilds: 0, maxDevices: 0 }, memoryPressure };
    const ios = await runDoctor(project, { ...options, host: 'darwin', platform: 'ios' });
    expect(ios).toContainEqual(
      expect.objectContaining({
        level: 'cost',
        detail: expect.stringContaining('critical host memory pressure'),
      }),
    );
    expect(existsSync(join(project, '.stim.json'))).toBe(false);
    memoryPressure.mockClear();
    const android = await runDoctor(project, { ...options, host: 'darwin', platform: 'android' });
    expect(memoryPressure).not.toHaveBeenCalled();
    expect(android.some((f) => /memory pressure|SimSlim/.test(f.title))).toBe(false);
    writeFileSync(join(project, '.stim.json'), JSON.stringify({ ios: { remote: 'eas' } }));
    const remote = await runDoctor(project, { ...options, host: 'darwin', platform: 'ios' });
    expect(memoryPressure).not.toHaveBeenCalled();
    expect(remote.some((f) => /memory pressure|SimSlim/.test(f.title))).toBe(false);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test('runDoctor notes a missing Argent call log only when Argent is set up and a local simulator is possible', async () => {
  const project = mkdtempSync(join(tmpdir(), 'stim-doctor-argent-'));
  const home = mkdtempSync(join(tmpdir(), 'stim-doctor-argent-home-'));
  const argentNotes = async (lookupArgent: () => boolean, env: NodeJS.ProcessEnv) =>
    (
      await runDoctor(project, {
        host: 'darwin',
        concurrency: { maxBuilds: 0, maxDevices: 0 },
        lookupArgent,
        remoteEnv: { HOME: home, ...env },
      })
    ).filter((finding) => finding.code === 'argent-call-log');
  try {
    writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'x' }));
    expect(await argentNotes(() => false, {})).toEqual([]);
    mkdirSync(join(home, '.argent'));
    expect(await argentNotes(() => false, {})).toHaveLength(1);
    rmSync(join(home, '.argent'), { recursive: true });

    const [onPath] = await argentNotes(() => true, {});
    expect(onPath).toMatchObject({ level: 'note', fix: expect.stringContaining('ARGENT_MCP_LOG') });
    expect(onPath?.detail).toContain(join(home, '.argent', 'mcp-calls.log'));

    mkdirSync(join(project, 'node_modules', '@swmansion', 'argent'), { recursive: true });
    writeFileSync(
      join(project, 'node_modules', '@swmansion', 'argent', 'package.json'),
      '{"name":"@swmansion/argent"}',
    );
    const log = join(home, 'calls.log');
    expect((await argentNotes(() => false, { ARGENT_MCP_LOG: log }))[0]?.detail).toContain(log);
    writeFileSync(log, '');
    expect(await argentNotes(() => false, { ARGENT_MCP_LOG: log })).toEqual([]);

    expect(await argentNotes(() => false, { ARGENT_MCP_LOG: home })).toHaveLength(1);

    for (const remote of ['studio-mac', 'remote-only']) {
      writeFileSync(join(project, '.stim.json'), JSON.stringify({ ios: { remote } }));
      expect(await argentNotes(() => true, {})).toEqual([]);
    }
  } finally {
    rmSync(project, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('runDoctor reports a SimSlim profile with an unknown category', async () => {
  const project = mkdtempSync(join(tmpdir(), 'stim-doctor-simslim-'));
  try {
    writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'x' }));
    writeFileSync(join(project, 'simslim.json'), '{"except":["nope"]}\n');
    writeFileSync(join(project, '.stim.json'), JSON.stringify({ ios: { simslimProfile: 'simslim.json' } }));
    const findings = await runDoctor(project, { host: 'darwin', concurrency: { maxBuilds: 0, maxDevices: 0 } });
    expect(findings).toContainEqual(
      expect.objectContaining({ level: 'cost', title: expect.stringContaining('SimSlim profile is invalid') }),
    );
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test('runDoctor reports a wrong-typed setting as a finding rather than refusing', async () => {
  const project = mkdtempSync(join(tmpdir(), 'stim-doctor-setting-shape-'));
  const home = mkdtempSync(join(tmpdir(), 'stim-doctor-setting-home-'));
  process.env.STIM_HOME = home;
  try {
    writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'x' }));
    writeFileSync(
      join(project, '.stim.json'),
      JSON.stringify({
        ios: { configuration: {} },
        optimizations: { metroWarmup: 'false' },
        metro: { warmupUrl: { ios: '/index.bundle?platform=android' } },
      }),
    );
    const findings = await runDoctor(project, { host: 'darwin', concurrency: { maxBuilds: 0, maxDevices: 0 } });
    const shapeFindings = findings.filter((finding) => /wrong type/i.test(finding.title));
    expect(shapeFindings.map((finding) => finding.detail)).toEqual([
      'Invalid optimizations.metroWarmup setting "false". Expected true or false.',
      'Invalid ios.configuration setting {}. Expected a string.',
      'Invalid metro.warmupUrl.ios setting "/index.bundle?platform=android". Expected an HTTP(S) URL or /path ending in .bundle with a matching platform query and no fragment.',
    ]);
    for (const finding of shapeFindings) {
      expect(finding.level).toBe('cost');
      expect(finding.fix).toMatch(/guide settings/);
    }
  } finally {
    delete process.env.STIM_HOME;
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }
});

test('runDoctor names a committed caches setting as inert', async () => {
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'stim-doctor-caches-')));
  const home = mkdtempSync(join(tmpdir(), 'stim-doctor-caches-home-'));
  process.env.STIM_HOME = home;
  try {
    writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'x' }));
    writeFileSync(join(project, '.stim.json'), JSON.stringify({ caches: ['~/.myapp-metro-cache'] }));
    const findings = await runDoctor(project, { host: 'darwin', concurrency: { maxBuilds: 0, maxDevices: 0 } });
    expect(findings.filter((finding) => /wrong type/i.test(finding.title))).toEqual([]);
    const inert = findings.filter((finding) => finding.title === 'A key in the config is inert');
    expect(inert.map((finding) => finding.detail)).toEqual([
      `caches in ${join(project, '.stim.json')} is not read by Stim, so its value changes nothing.`,
    ]);
  } finally {
    delete process.env.STIM_HOME;
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }
});

test('checkFingerprintParity is silent when the hashes agree or either side is unknown', () => {
  expect(checkFingerprintParity({ projectHash: 'a', worktreeHash: 'a' })).toBe(null);
  expect(checkFingerprintParity({ projectHash: null, worktreeHash: 'a' })).toBe(null);
  expect(checkFingerprintParity({ projectHash: 'a', worktreeHash: null })).toBe(null);
  expect(checkFingerprintParity()).toBe(null);
});

test('a parity mismatch names the differing sources, the dirty files, the consequence and the cost', () => {
  const f = checkFingerprintParity({
    projectHash: 'aaa',
    worktreeHash: 'bbb',
    changed: ['app.json', 'ios/Podfile.lock', 'android/build.gradle', 'package.json'],
    dirtyFiles: ['app.json'],
  });
  assert(f);
  expect(f.level).toBe('note');
  expect(f.title).toMatch(/fresh worktree/);
  expect(f.detail).toMatch(/app\.json, ios\/Podfile\.lock, android\/build\.gradle/);
  expect(f.detail).toMatch(/and 1 more/);
  expect(f.detail).toMatch(/git reports app\.json/);
  expect(f.detail).toMatch(/MISS/);
  expect(f.detail).toMatch(/fingerprint twice/);
  expect(f.detail).toMatch(/\.git\/worktrees/);
  expect(f.detail).toMatch(/cleaned up/);
});

test('the parity fix warns against ignoring a real native input', () => {
  const f = checkFingerprintParity({ projectHash: 'aaa', worktreeHash: 'bbb' });
  assert(f);
  expect(f.fix).toMatch(/Never ignore a real native input/);
});

test('detectFingerprintParity against a real repo: a dirty app.json fires the note and the temp worktree is cleaned up', async () => {
  resetExecutor();
  const base = mkdtempSync(join(tmpdir(), 'stim-parity-repo-'));
  const repo = join(base, 'repo');
  try {
    mkdirSync(repo, { recursive: true });
    const git = (cmd: string) => execSync(cmd, { cwd: repo, encoding: 'utf-8' });
    git('git init -q');
    git('git config user.email test@example.com');
    git('git config user.name test');
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'app' }));
    writeFileSync(join(repo, 'app.json'), JSON.stringify({ expo: { name: 'app' } }));
    mkdirSync(join(repo, 'ios'));
    writeFileSync(join(repo, 'ios', 'Podfile'), '');
    git('git add package.json app.json ios');
    git('git commit -q -m init');
    writeFileSync(join(repo, 'app.json'), JSON.stringify({ expo: { name: 'app', scheme: 'dirty' } }));

    const createFingerprint = async (dir: string) => {
      const hash = createHash('sha1')
        .update(readFileSync(join(dir, 'app.json'), 'utf-8'))
        .digest('hex');
      return { hash, portable: true, inputs: [{ name: 'app.json', kind: 'file', hash }] };
    };

    const executor = getExecutor();
    let temporaryWorktree: string | undefined;
    const delayed = (file: string, args: string[]) =>
      file === 'git' && args.includes('add')
        ? {
            file: process.execPath,
            args: [
              '-e',
              "setTimeout(() => { const { spawnSync } = require('node:child_process'); const result = spawnSync('git', process.argv.slice(1), { stdio: 'inherit' }); process.exit(result.status ?? 1); }, 200)",
              '--',
              ...args,
            ],
          }
        : { file, args };
    const runFile: typeof executor.runFile = (file, args, options) => {
      const call = delayed(file, args);
      return executor.runFile(call.file, call.args, options);
    };
    setExecutor({
      ...executor,
      runFile,
      runFileQuiet(file, args, options) {
        try {
          return runFile(file, args, options);
        } catch {
          return null;
        }
      },
      runFileAsync(file, args, options) {
        if (args.some((arg: string) => arg.endsWith('fingerprint-precompute.mjs')))
          return createFingerprint(JSON.parse(String(options.input)).root).then(JSON.stringify);
        if (file === 'git' && args.includes('worktree') && args.includes('remove')) {
          throw new Error('Git removal failed');
        }
        if (file === 'git' && args.includes('add')) temporaryWorktree = args.at(-2);
        const call = delayed(file, args);
        return executor.runFileAsync(call.file, call.args, options);
      },
    });
    const started = Date.now();
    let finished = false;
    const pending = detectFingerprintParity(repo).then((finding) => {
      finished = true;
      return finding;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(Date.now() - started).toBeLessThan(150);
    expect(finished).toBe(false);
    const finding = await pending;
    assert(finding, 'expected the parity note to fire');
    expect(finding.level).toBe('note');
    expect(finding.title).toMatch(/fresh worktree/);
    expect(finding.detail).toMatch(/app\.json/);
    expect(finding.detail).toMatch(/git reports app\.json/);
    assert(temporaryWorktree);
    expect(existsSync(temporaryWorktree)).toBe(false);

    const worktrees = git('git worktree list').trim().split('\n');
    expect(worktrees.length).toBe(1);
    const stale = existsSync(join(repo, '.git', 'worktrees'))
      ? execSync(`ls ${JSON.stringify(join(repo, '.git', 'worktrees'))}`, { encoding: 'utf-8' }).trim()
      : '';
    expect(stale).toBe('');
  } finally {
    resetExecutor();
    rmSync(base, { recursive: true, force: true });
  }
});

test('a parity check leaves no workspace state for its temporary worktree', async () => {
  const base = mkdtempSync(join(tmpdir(), 'stim-parity-state-'));
  const repo = join(base, 'repo');
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  try {
    git('init', '-q');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'test');
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'app' }));
    git('add', '.');
    git('commit', '-qm', 'fixture');
    const executor = getExecutor();
    setExecutor({
      ...executor,
      runFileAsync(file, args, options) {
        if (args.some((arg: string) => arg.endsWith('fingerprint-precompute.mjs')))
          return Promise.resolve(JSON.stringify({ hash: 'same', portable: true, inputs: [] }));
        return executor.runFileAsync(file, args, options);
      },
    });
    expect(await detectFingerprintParity(repo, { platform: 'android' })).toBeNull();

    expect(readdirSync(join(testHome, 'workspaces')).filter((name) => name.startsWith('head--'))).toEqual([]);
  } finally {
    resetExecutor();
    rmSync(base, { recursive: true, force: true });
  }
});

test('doctor reports the run holding the workspace instead of failing its fingerprint checks', async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'stim-doctor-held-')));
  const repo = join(base, 'repo');
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  const held = tryAcquireClaim({
    root: join(testHome, 'workspaces', workspaceName(repo), 'native-run.lock'),
    mode: 'exclusive',
    details: { command: 'ios', platform: 'ios', slot: 'default' },
  }).acquired;
  assert(held);
  try {
    git('init', '-q');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'test');
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ dependencies: { expo: '*', 'react-native': '*' } }));
    writeFileSync(join(repo, 'app.json'), JSON.stringify({ expo: { name: 'app' } }));
    writeFileSync(join(repo, '.gitignore'), 'android/\n');
    mkdirSync(join(repo, 'android'));
    git('add', '.');
    git('commit', '-qm', 'fixture');
    recordPrebuild(repo, 'android', 'a'.repeat(40));
    const { context } = await inspectDoctor(repo, {
      concurrency: { maxBuilds: 0, maxDevices: 0 },
      host: 'linux',
      platform: 'android',
    });
    const findings = (await reactNativeProjectDoctor(repo).inspectAsync?.(context)) ?? [];
    const holder = expect.stringContaining(`${repo} is held by \`stim ios\` (pid ${process.pid}`);
    const fix = 'Run the command again after it finishes.';
    expect(findings).toContainEqual(
      expect.objectContaining({ level: 'note', title: 'Build fingerprint', detail: holder, fix }),
    );
    expect(findings).toContainEqual(
      expect.objectContaining({ level: 'note', title: 'Fingerprint parity could not be checked', detail: holder, fix }),
    );
    expect(findings).toContainEqual({
      level: 'note',
      title: "The prebuild record for the source checkout's android/ was not checked",
      detail: holder,
      fix,
    });
    expect(findings.filter((finding) => finding.level === 'cost')).toEqual([]);
  } finally {
    releaseClaim(held);
    rmSync(base, { recursive: true, force: true });
  }
}, 30_000);

test('parity retains its registered worktree when fingerprint cleanup is unverified', async () => {
  const base = mkdtempSync(join(tmpdir(), 'stim-parity-retained-'));
  const repo = join(base, 'repo');
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  let retained: string | undefined;
  try {
    git('init', '-q');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'test');
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'app' }));
    git('add', '.');
    git('commit', '-qm', 'fixture');
    const executor = getExecutor();
    setExecutor({
      ...executor,
      runFileAsync(file, args, options) {
        if (args.some((arg: string) => arg.endsWith('fingerprint-precompute.mjs')))
          throw Object.assign(new Error('unverified fingerprint cleanup'), { reportCleanup: true });
        return executor.runFileAsync(file, args, options);
      },
    });
    const failure = await detectFingerprintParity(repo, { operation: processContext(repo) }).catch(
      (error: unknown) => error,
    );
    const worktrees = git('worktree', 'list', '--porcelain')
      .split('\n')
      .filter((line) => line.startsWith('worktree '));
    retained = worktrees.map((line) => line.slice('worktree '.length)).find((path) => path !== realpathSync(repo));
    assert(retained, 'The temporary worktree should remain registered.');
    expect(failure).toMatchObject({ reportCleanup: true, remedy: expect.stringContaining(retained) });
    expect(existsSync(retained)).toBe(true);
  } finally {
    resetExecutor();
    if (retained) git('worktree', 'remove', '--force', '--force', retained);
    if (retained) rmSync(dirname(retained), { recursive: true, force: true });
    rmSync(base, { recursive: true, force: true });
  }
});

test('an aborted parity check unregisters its worktree and removes its directory', async () => {
  const base = mkdtempSync(join(tmpdir(), 'stim-parity-aborted-'));
  const repo = join(base, 'repo');
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' });
  try {
    git('init', '-q');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'test');
    writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'app' }));
    git('add', '.');
    git('commit', '-qm', 'fixture');
    const controller = new AbortController();
    let temporaryWorktree: string | undefined;
    const executor = getExecutor();
    setExecutor({
      ...executor,
      runFileAsync(file, args, options) {
        if (file === 'git' && args.includes('add')) temporaryWorktree = args.at(-2);
        if (args.some((arg: string) => arg.endsWith('fingerprint-precompute.mjs'))) {
          controller.abort(new Error('aborted'));
          throw controller.signal.reason;
        }
        return executor.runFileAsync(file, args, options);
      },
    });
    const custom = join(base, 'custom-tmp');
    mkdirSync(custom);
    const leftover = join(custom, 'stim-parity-ended1');
    mkdirSync(join(leftover, 'head'), { recursive: true });
    await writeEndedOwnerRecord(leftover, repo);
    const context = processContext(repo);
    const operation = { ...context, env: { ...context.env, STIM_TMPDIR: custom }, signal: controller.signal };
    await expect(detectFingerprintParity(repo, { operation })).rejects.toThrow('aborted');
    assert(temporaryWorktree);
    expect(dirname(dirname(temporaryWorktree))).toBe(realpathSync.native(custom));
    expect(existsSync(leftover)).toBe(false);
    expect(existsSync(dirname(temporaryWorktree))).toBe(false);
    expect(
      git('worktree', 'list', '--porcelain')
        .split('\n')
        .filter((line) => line.startsWith('worktree ')),
    ).toHaveLength(1);
  } finally {
    resetExecutor();
    rmSync(base, { recursive: true, force: true });
  }
});

test('detectFingerprintParity against a real repo: a clean checkout is silent', async () => {
  resetExecutor();
  const base = mkdtempSync(join(tmpdir(), 'stim-parity-clean-'));
  const repo = join(base, 'repo');
  try {
    mkdirSync(repo, { recursive: true });
    const git = (cmd: string) => execSync(cmd, { cwd: repo, encoding: 'utf-8' });
    git('git init -q');
    git('git config user.email test@example.com');
    git('git config user.name test');
    writeFileSync(join(repo, 'app.json'), JSON.stringify({ expo: { name: 'app' } }));
    mkdirSync(join(repo, 'ios'));
    writeFileSync(join(repo, 'ios', 'Podfile'), '');
    git('git add app.json ios');
    git('git commit -q -m init');

    const createFingerprint = async (dir: string) => {
      const hash = createHash('sha1')
        .update(readFileSync(join(dir, 'app.json'), 'utf-8'))
        .digest('hex');
      return { hash, portable: true, inputs: [{ name: 'app.json', kind: 'file', hash }] };
    };

    const executor = getExecutor();
    setExecutor({
      ...executor,
      runFileAsync: (file, args, options) =>
        args.some((arg: string) => arg.endsWith('fingerprint-precompute.mjs'))
          ? createFingerprint(JSON.parse(String(options.input)).root).then(JSON.stringify)
          : executor.runFileAsync(file, args, options),
    });
    expect(await detectFingerprintParity(repo)).toBe(null);
    expect(execSync('git worktree list', { cwd: repo, encoding: 'utf-8' }).trim().split('\n').length).toBe(1);
  } finally {
    resetExecutor();
    rmSync(base, { recursive: true, force: true });
  }
});

test('a project with no remote device gets no remote finding', () => {
  expect(checkRemoteDevice({})).toBeNull();
  expect(checkRemoteDevice({ agentDeviceOnPath: true, easCliResolvable: true })).toBeNull();
  expect(checkRemoteDevice({ daemonInEnv: true, agentDeviceOnPath: true })).toBeNull();
});

test('a configured remote with no agent-device is a cost, not a note', () => {
  const f = checkRemoteDevice({ configured: 'eas', agentDeviceOnPath: false });
  assert(f);
  expect(f.level).toBe('cost');
  expect(f.fix).toContain('agent-device');
  expect(f.detail).toContain('stim ios --remote eas');
  expect(f.detail).toContain('stim android --remote eas');
  expect(f.detail).not.toContain('`stim ios --remote`');
});

test('doctor points to the unusable project binary instead of suggesting a global install', async () => {
  const project = join(testHome, 'project');
  mkdirSync(project);
  writeFileSync(join(project, 'package.json'), '{}');
  writeFileSync(join(project, '.stim.json'), JSON.stringify({ agentDeviceBin: '.', ios: { remote: 'proxy' } }));
  const findings = await runDoctor(project, { platform: 'ios', remoteEnv: {} });
  expect(findings.find(({ code }) => code === 'agent-device-bin')?.fix).toContain('agentDeviceBin');
  expect(findings.map(({ fix }) => fix)).not.toContain('npm i -g agent-device');
});

test('doctor leaves a STIM_AGENT_DEVICE_BIN relative to the calling directory alone', async () => {
  const project = join(testHome, 'project');
  mkdirSync(project);
  writeFileSync(join(project, 'package.json'), '{}');
  const findings = await runDoctor(project, {
    platform: 'ios',
    remoteEnv: { STIM_AGENT_DEVICE_BIN: '../node_modules/.bin/agent-device' },
  });
  expect(findings.filter(({ detail, fix }) => `${detail} ${fix}`.includes('STIM_AGENT_DEVICE_BIN'))).toEqual([]);
});

test('doctor finds the configured agent-device for a remote backend when PATH does not', async () => {
  mockFixedAgentDeviceMissing();
  const project = join(testHome, 'project');
  mkdirSync(project);
  writeFileSync(join(project, 'package.json'), '{}');
  writeFileSync(join(project, '.stim.json'), JSON.stringify({ ios: { remote: 'proxy' } }));
  const script = join(testHome, 'agent-device.mjs');
  const executor = getExecutor();
  setExecutor({
    ...executor,
    findExecutable: (name, options) => (name === 'agent-device' ? null : executor.findExecutable(name, options)),
  });
  const findings = () =>
    runDoctor(project, {
      platform: 'ios',
      concurrency: () => ({ maxBuilds: 0, maxDevices: 0 }),
      remoteEnv: {
        STIM_AGENT_DEVICE_BIN: script,
        AGENT_DEVICE_DAEMON_BASE_URL: 'https://proxy.example/agent-device',
        AGENT_DEVICE_DAEMON_AUTH_TOKEN: 'tok_proxy',
      },
    });
  try {
    expect((await findings()).map(({ title }) => title)).toContain(
      'A remote device is configured, but agent-device is missing',
    );
    writeFileSync(script, '');
    expect((await findings()).map(({ title }) => title)).toContain('This project uses a remote proxy');
  } finally {
    resetExecutor();
  }
});

test('the eas backend reports an eas-cli without the simulator commands', () => {
  const f = checkRemoteDevice({
    configured: 'eas',
    agentDeviceOnPath: true,
    easCliResolvable: true,
    readEasCliVersion: () => 'eas-cli/19.0.1 darwin-arm64 node-v22.22.2',
  });
  assert(f);
  expect(f.level).toBe('cost');
  expect(f.title).toContain('eas-cli 19.0.1');
  expect(f.detail).toContain('STIM_REMOTE_EAS_UNAVAILABLE');
  expect(f.fix).toContain('21.6.0');
});

test.each([
  ['proxy', 'eas'],
  ['eas', 'proxy'],
] as const)('runDoctor checks mixed %s and %s platform backends', async (iosBackend, androidBackend) => {
  const project = mkdtempSync(join(tmpdir(), 'stim-doc-remote-'));
  try {
    writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'x' }));
    writeFileSync(
      join(project, '.stim.json'),
      JSON.stringify({ ios: { remote: iosBackend }, android: { remote: androidBackend } }),
    );
    const findings = await runDoctor(project, {
      concurrency: () => ({ maxBuilds: 0, maxDevices: 0 }),
      remoteEnv: {
        AGENT_DEVICE_DAEMON_BASE_URL: 'https://proxy.example/agent-device',
        AGENT_DEVICE_DAEMON_AUTH_TOKEN: 'tok_proxy',
      },
      lookupAgentDevice: () => true,
      lookupEasCli: () => false,
    });

    expect(findings.filter((finding) => finding.title === 'This project uses a remote proxy')).toHaveLength(1);
    expect(findings.filter((finding) => finding.title.includes('no eas-cli'))).toHaveLength(1);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test('runDoctor keeps shared checks and filters native checks and remote backends', async () => {
  const project = mkdtempSync(join(tmpdir(), 'stim-doc-platform-'));
  const home = mkdtempSync(join(tmpdir(), 'stim-doc-platform-home-'));
  process.env.STIM_HOME = home;
  try {
    writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'x' }));
    mkdirSync(join(project, 'ios'));
    mkdirSync(join(project, 'android'));
    writeFileSync(join(project, 'ios', 'Podfile'), 'COMPILATION_CACHE_ENABLE_CACHING = YES\n');
    writeFileSync(join(project, 'ios', 'Podfile.properties.json'), JSON.stringify({ 'apple.ccacheEnabled': 'true' }));
    writeFileSync(join(project, 'simslim.json'), '{}\n');
    writeFileSync(join(project, 'metro.config.js'), 'if (process.env.CACHE) config.cacheStores = [];\n');
    writeFileSync(
      join(project, '.stim.json'),
      JSON.stringify({
        ios: { remote: 'proxy', simslimProfile: 'simslim.json' },
        android: { remote: 'eas' },
      }),
    );
    writeFileSync(
      join(home, 'config.json'),
      JSON.stringify({ pool: { iosParkedMax: 'bad', androidParkedMax: 'bad' } }),
    );
    const options = {
      concurrency: { maxBuilds: 0, maxDevices: 0 },
      remoteEnv: {
        AGENT_DEVICE_DAEMON_BASE_URL: 'https://proxy.example/agent-device',
        AGENT_DEVICE_DAEMON_AUTH_TOKEN: 'tok_proxy',
      },
      lookupAgentDevice: () => true,
      lookupEasCli: () => false,
      lookupCcache: () => true,
    };

    const ios = await runDoctor(project, { ...options, host: 'darwin', platform: 'ios', xcodeMajor: 26 });
    const android = await runDoctor(project, { ...options, host: 'darwin', platform: 'android', xcodeMajor: null });

    for (const findings of [ios, android]) {
      expect(findings.some((finding) => finding.title.includes('metro.config.js'))).toBe(true);
    }
    expect(ios.some((finding) => finding.title.includes('Stim leaves Xcode compilation caching off'))).toBe(true);
    expect(ios.some((finding) => finding.title === 'This project uses a remote proxy')).toBe(true);
    expect(ios.some((finding) => finding.title.includes('simulator pool bound'))).toBe(true);
    expect(ios.some((finding) => finding.title.includes('no eas-cli'))).toBe(false);
    expect(android.some((finding) => finding.title.includes('Stim leaves Xcode compilation caching off'))).toBe(false);
    expect(android.some((finding) => finding.title.includes('SimSlim'))).toBe(false);
    expect(android.some((finding) => finding.title === 'This project uses a remote proxy')).toBe(false);
    expect(android.some((finding) => finding.title.includes('simulator pool bound'))).toBe(false);
    expect(android.some((finding) => finding.title.includes('emulator pool bound'))).toBe(true);
    expect(ios.some((finding) => finding.title.includes('emulator pool bound'))).toBe(false);
    expect(android.some((finding) => finding.title.includes('no eas-cli'))).toBe(true);
  } finally {
    delete process.env.STIM_HOME;
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }
});

test('runDoctor checks one shared backend once', async () => {
  const project = mkdtempSync(join(tmpdir(), 'stim-doc-remote-'));
  try {
    writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'x' }));
    writeFileSync(
      join(project, '.stim.json'),
      JSON.stringify({ ios: { remote: 'proxy' }, android: { remote: 'proxy' } }),
    );
    const findings = await runDoctor(project, {
      host: 'darwin',
      concurrency: () => ({ maxBuilds: 0, maxDevices: 0 }),
      remoteEnv: {
        AGENT_DEVICE_DAEMON_BASE_URL: 'https://proxy.example/agent-device',
        AGENT_DEVICE_DAEMON_AUTH_TOKEN: 'tok_proxy',
      },
      lookupAgentDevice: () => true,
      lookupEasCli: () => false,
    });

    expect(findings.filter((finding) => finding.title === 'This project uses a remote proxy')).toHaveLength(1);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test('runDoctor resolves the app-local SimSlim profile and ignores a monorepo root profile', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'stim-doc-monorepo-'));
  const project = join(repo, 'apps', 'mobile');
  try {
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'mobile' }));
    writeFileSync(join(project, 'simslim.json'), '{}\n');
    writeFileSync(join(repo, '.stim.json'), JSON.stringify({ ios: { simslimProfile: 'missing.json' } }));
    writeFileSync(join(project, '.stim.json'), JSON.stringify({ ios: { simslimProfile: 'simslim.json' } }));
    execSync('git init -q', { cwd: repo });

    const findings = await runDoctor(project, {
      host: 'darwin',
      concurrency: () => ({ maxBuilds: 0, maxDevices: 0 }),
    });

    expect(findings.some((finding) => finding.title === 'The SimSlim profile is invalid')).toBe(false);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test.each([
  ['AGENT_DEVICE_DAEMON_BASE_URL', '   ', 'proxy-token-fixture'],
  ['AGENT_DEVICE_DAEMON_AUTH_TOKEN', 'https://proxy.example/agent-device', '\t\n'],
] as const)('runDoctor rejects a whitespace-only %s', async (_missingVariable, baseUrl, token) => {
  const project = mkdtempSync(join(tmpdir(), 'stim-doc-remote-'));
  try {
    writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'x' }));
    writeFileSync(join(project, '.stim.json'), JSON.stringify({ ios: { remote: 'proxy' } }));
    const findings = await runDoctor(project, {
      host: 'darwin',
      concurrency: () => ({ maxBuilds: 0, maxDevices: 0 }),
      remoteEnv: {
        AGENT_DEVICE_DAEMON_BASE_URL: baseUrl,
        AGENT_DEVICE_DAEMON_AUTH_TOKEN: token,
      },
      lookupAgentDevice: () => true,
    });

    expect(findings.some((finding) => finding.title === 'The remote proxy credentials are missing')).toBe(true);
    expect(findings.some((finding) => finding.title === 'This project uses a remote proxy')).toBe(false);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test('doctor --json prints exactly one line of JSON on stdout', async () => {
  const project = mkdtempSync(join(tmpdir(), 'stim-doctor-cli-'));
  const home = mkdtempSync(join(tmpdir(), 'stim-doctor-cli-home-'));
  process.env.STIM_HOME = home;
  const cwd = process.cwd();
  const logs: string[] = [];
  const originalLog = console.log;
  writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'app' }));
  const doctor = doctorOp(() => testStimVersions);
  console.log = (msg) => logs.push(String(msg));
  process.chdir(project);
  try {
    await runCli(doctor, ['--json'], { version: '1.2.3' });
  } finally {
    process.chdir(cwd);
    console.log = originalLog;
    delete process.env.STIM_HOME;
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }
  expect(logs.length).toBe(1);
  const [line] = logs;
  assert(line);
  expect(line).not.toContain('\n');
  const payload = JSON.parse(line);
  expect(Array.isArray(payload.findings)).toBe(true);
  expect(typeof payload.project).toBe('string');
  expect(payload.platform).toBe(null);
  expect(payload.stim.runningVersion).toBe('1.2.3');
  expect(payload.stim.resolved).toBe(null);
});

test('doctor success output groups iOS checks and optional capabilities', () => {
  const output = doctorSuccessLines('ios', testStimVersions, null, reactNativeDoctorSuccessLines('ios')).join('\n');

  expect(output).toContain('Doctor (iOS)');
  expect(output).toContain('result      PASS');
  expect(output).toContain('findings    0');
  expect(output).toContain('version     1.2.3');
  expect(output).toContain('resolved    not found on PATH');
  expect(output).toContain('Project');
  expect(output).toContain('iOS');
  expect(output).toContain('setup       CocoaPods, warm state, effective Debug simulator architectures');
  expect(output).toContain('caches      Metro, Xcode compilation, ccache, build provider');
  expect(output).toContain('Handled automatically');
  expect(output).toContain('missing project cache settings are healthy');
  expect(output.match(/^Shared$/gm)).toHaveLength(1);
  expect(output).not.toContain('Android');
  expect(output).not.toContain('Nothing to flag means');
});

test('doctor success output scopes native checks to Android', () => {
  const output = doctorSuccessLines('android', testStimVersions, null, reactNativeDoctorSuccessLines('android')).join(
    '\n',
  );

  expect(output).toContain('Doctor (Android)');
  expect(output).toContain('Android');
  expect(output).toContain('setup       Android SDK, warm state');
  expect(output).toContain('caches      Metro, Gradle, ccache, build provider');
  expect(output).not.toContain('Xcode compilation');
  expect(output).not.toContain('SimSlim');
});

test('doctor --platform includes the selection in JSON and suppresses the other warm-state finding', async () => {
  const project = mkdtempSync(join(tmpdir(), 'stim-doctor-cli-platform-'));
  const home = mkdtempSync(join(tmpdir(), 'stim-doctor-cli-platform-home-'));
  process.env.STIM_HOME = home;
  const cwd = process.cwd();
  const logs: string[] = [];
  const originalLog = console.log;
  writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'app', dependencies: { 'react-native': '*' } }));
  mkdirSync(join(project, 'node_modules'));
  mkdirSync(join(project, 'ios'));
  mkdirSync(join(project, 'android'));
  const doctor = doctorOp(() => testStimVersions);
  console.log = (msg) => logs.push(String(msg));
  process.chdir(project);
  try {
    await runCli(doctor, ['--json', '--platform', 'ios'], { version: '1.2.3' });
  } finally {
    process.chdir(cwd);
    console.log = originalLog;
    delete process.env.STIM_HOME;
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }
  expect(logs).toHaveLength(1);
  const payload = JSON.parse(logs[0] as string);
  expect(payload.platform).toBe('ios');
  expect(payload.findings.some((finding: Finding) => finding.title.includes('Android warm'))).toBe(false);
  const localIos = process.platform === 'darwin';
  expect(payload.findings.some((finding: Finding) => finding.title.includes('iOS warm'))).toBe(localIos);
  expect(
    payload.findings.some((finding: Finding) => finding.title.includes('iOS runs on a remote Mac or through EAS')),
  ).toBe(!localIos);
});

test.each(['win32'] as const)(
  'on a %s host doctor --platform ios points at --remote eas instead of Xcode, CocoaPods and SimSlim',
  async (host) => {
    const project = mkdtempSync(join(tmpdir(), 'stim-doc-ios-host-'));
    try {
      writeFileSync(
        join(project, 'package.json'),
        JSON.stringify({ dependencies: { expo: '~57.0.0', 'react-native': '0.86.3' } }),
      );
      writeFileSync(join(project, 'package-lock.json'), '{}');
      writeFileSync(join(project, 'app.json'), JSON.stringify({ expo: { name: 'fixture' } }));
      writeFileSync(join(project, '.stimrc.json'), JSON.stringify({ ios: { simslimProfile: 'lean' } }));
      mkdirSync(join(project, 'ios'), { recursive: true });
      writeFileSync(join(project, 'ios', 'Podfile.lock'), 'pods\n');
      mkdirSync(join(project, 'android'));
      const options = {
        platform: 'ios' as const,
        concurrency: { maxBuilds: 0, maxDevices: 0 },
        lookupCcache: () => false,
        memoryPressure: () => 'critical' as const,
      };
      const titles = (await runProjectDoctor(project, { ...options, host })).map((finding) => finding.title);
      expect(titles).toContain(`iOS runs on a remote Mac or through EAS on this ${host} host`);
      expect(titles).toContain('The source checkout has no installed dependencies');
      expect(titles.join('\n')).not.toMatch(/CocoaPods|SimSlim|iOS warm|architecture|memory pressure|Android warm/);
      const remote = (await runProjectDoctor(project, { ...options, host })).find((finding) =>
        finding.title.startsWith('iOS runs on a remote Mac or through EAS'),
      );
      expect(remote?.fix).toContain('stim ios --remote eas --eas-profile');

      const mac = (await runProjectDoctor(project, { ...options, host: 'darwin' })).map((finding) => finding.title);
      expect(mac).not.toContain(`iOS runs on a remote Mac or through EAS on this ${host} host`);
      expect(mac).toContain('The source checkout CocoaPods state is missing');

      const both = (await runProjectDoctor(project, { ...options, platform: undefined, host })).map(
        (finding) => finding.title,
      );
      expect(both.join('\n')).not.toMatch(/iOS runs on a remote Mac or through EAS|CocoaPods|iOS warm/);
      expect(both).toContain('The source checkout has no Android warm build output');
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  },
);

test('doctor --platform android does not invoke Xcode tooling', async () => {
  const project = mkdtempSync(join(tmpdir(), 'stim-doctor-cli-android-'));
  const home = mkdtempSync(join(tmpdir(), 'stim-doctor-cli-android-home-'));
  process.env.STIM_HOME = home;
  const cwd = process.cwd();
  const logs: string[] = [];
  const calls: string[] = [];
  const originalLog = console.log;
  writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'app', dependencies: { 'react-native': '*' } }));
  mkdirSync(join(project, 'node_modules'));
  mkdirSync(join(project, 'android'));
  setExecutor({
    runFile: (file: string, args: string[]) => {
      calls.push([file, ...args].join(' '));
      if (args.some((arg) => arg.endsWith('fingerprint-precompute.mjs'))) return '[]';
      return '';
    },
    runFileQuiet: (file: string, args: string[]) => {
      calls.push([file, ...args].join(' '));
      return null;
    },
    spawn: () => {
      throw new Error('unexpected spawn');
    },
  });
  const doctor = doctorOp(() => testStimVersions);
  console.log = (msg) => logs.push(String(msg));
  process.chdir(project);
  try {
    await runCli(doctor, ['--json', '--platform', 'android'], { version: '1.2.3' });
  } finally {
    process.chdir(cwd);
    console.log = originalLog;
    resetExecutor();
    delete process.env.STIM_HOME;
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }
  expect(logs).toHaveLength(1);
  expect(calls.some((call) => call.includes('xcodebuild'))).toBe(false);
});

test.each(['win32'] as const)('doctor --platform ios on a %s host runs no Xcode probe', async (host) => {
  const project = mkdtempSync(join(tmpdir(), 'stim-doctor-cli-ios-host-'));
  const home = mkdtempSync(join(tmpdir(), 'stim-doctor-cli-ios-host-home-'));
  process.env.STIM_HOME = home;
  const cwd = process.cwd();
  const logs: string[] = [];
  const calls: string[] = [];
  const originalLog = console.log;
  writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'app', dependencies: { 'react-native': '*' } }));
  mkdirSync(join(project, 'node_modules'));
  mkdirSync(join(project, 'ios'));
  setExecutor({
    runFile: (file: string, args: string[]) => {
      calls.push([file, ...args].join(' '));
      if (args.some((arg) => arg.endsWith('fingerprint-precompute.mjs'))) return '[]';
      return '';
    },
    runFileQuiet: (file: string, args: string[]) => {
      calls.push([file, ...args].join(' '));
      return null;
    },
    spawn: () => {
      throw new Error('unexpected spawn');
    },
  });
  const doctor = doctorOp(() => testStimVersions, host);
  console.log = (msg) => logs.push(String(msg));
  process.chdir(project);
  try {
    await runCli(doctor, ['--json', '--platform', 'ios'], { version: '1.2.3' });
  } finally {
    process.chdir(cwd);
    console.log = originalLog;
    resetExecutor();
    delete process.env.STIM_HOME;
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }
  expect(calls.some((call) => call.includes('xcodebuild'))).toBe(false);
  const payload = JSON.parse(logs[0] as string);
  const titles = payload.findings.map((finding: Finding) => finding.title);
  expect(titles).toContain(`iOS runs on a remote Mac or through EAS on this ${host} host`);
});

test('doctor --discovered names what to fix on its first and last lines, around the checkout listing', async () => {
  const project = mkdtempSync(join(tmpdir(), 'stim-doctor-cli-verdict-'));
  const home = mkdtempSync(join(tmpdir(), 'stim-doctor-cli-verdict-home-'));
  process.env.STIM_HOME = home;
  const cwd = process.cwd();
  const logs: string[] = [];
  const originalLog = console.log;
  writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'app', dependencies: { 'react-native': '*' } }));
  writeFileSync(join(project, 'package-lock.json'), '{}');
  mkdirSync(join(project, 'ios'));
  setExecutor({
    runFile: (_file: string, args: string[]) =>
      args.some((arg) => arg.endsWith('fingerprint-precompute.mjs')) ? '[]' : '',
    runFileQuiet: () => null,
    spawn: () => {
      throw new Error('unexpected spawn');
    },
  });
  const doctor = doctorOp(() => testStimVersions, 'linux');
  console.log = (msg) => logs.push(String(msg));
  process.chdir(project);
  try {
    await runCli(doctor, ['--platform', 'ios', '--discovered'], { version: '1.2.3' });
  } finally {
    process.chdir(cwd);
    console.log = originalLog;
    resetExecutor();
    delete process.env.STIM_HOME;
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }
  const missing = 'The source checkout has no installed dependencies';
  const listing = logs.findIndex((line) => line.includes('Checkouts Stim does not fully manage'));
  expect(logs.slice(0, 2).join('\n')).toMatch(new RegExp(`result +\\d+ to fix: .*${missing}`));
  expect(listing).toBeGreaterThan(1);
  expect(logs.at(-1)).toContain(missing);
});

test('doctor with a positional platform points at --platform', async () => {
  await expect(
    runCli(
      doctorOp(() => testStimVersions),
      ['ios'],
      { version: '1.2.3' },
    ),
  ).rejects.toThrow(
    "error: too many arguments for 'doctor'. Expected 0 arguments but got 1: ios. Pass a platform as --platform ios.",
  );
  await expect(
    runCli(
      doctorOp(() => testStimVersions),
      ['--platform', 'ios', 'android'],
      { version: '1.2.3' },
    ),
  ).rejects.toThrow('got 1: android. --platform takes one platform; leave it out to check every platform.');
});

test('on win32 doctor flags CR bytes in ios/.xcode.env whatever core.autocrlf says', async () => {
  const project = mkdtempSync(join(tmpdir(), 'stim-doctor-xcode-env-crlf-'));
  const gitCalls: string[][] = [];
  setExecutor({
    runFile: () => '',
    runFileQuiet: (file: string, args: string[] = []) => {
      if (file === 'git') gitCalls.push([file, ...args]);
      return null;
    },
    spawn: () => {},
  });
  try {
    writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'app' }));
    mkdirSync(join(project, 'node_modules'));
    mkdirSync(join(project, 'ios'));
    const options = { platform: 'ios' as const, concurrency: { maxBuilds: 0, maxDevices: 0 } };
    const title = 'ios/.xcode.env has CRLF line endings';
    const titlesOn = async (host: NodeJS.Platform) =>
      (await runDoctor(project, { ...options, host })).map((f) => f.title);

    expect(await titlesOn('win32')).not.toContain(title);
    writeFileSync(join(project, 'ios', '.xcode.env'), 'export NODE_BINARY=$(command -v node)\n');
    expect(await titlesOn('win32')).not.toContain(title);

    writeFileSync(join(project, 'ios', '.xcode.env'), 'export NODE_BINARY=$(command -v node)\r\n');
    const found = (await runDoctor(project, { ...options, host: 'win32' })).find((f) => f.title === title);
    expect(found?.level).toBe('cost');
    expect(found?.detail).toContain('core.autocrlf');
    expect(found?.fix).toContain('git config core.autocrlf input');
    expect(found?.fix).toContain('git checkout -- ios/.xcode.env');
    expect(found?.fix).toContain('.gitattributes');
    expect(gitCalls.some((call) => call.includes('core.autocrlf'))).toBe(false);

    expect(await titlesOn('darwin')).not.toContain(title);
    expect(await titlesOn('linux')).not.toContain(title);
    expect(
      (await runDoctor(project, { ...options, platform: 'android', host: 'win32' })).map((f) => f.title),
    ).not.toContain(title);
  } finally {
    resetExecutor();
    rmSync(project, { recursive: true, force: true });
  }
});

test('doctor records its run per platform in the project record', async () => {
  const project = mkdtempSync(join(tmpdir(), 'stim-doctor-record-'));
  const cwd = process.cwd();
  const originalLog = console.log;
  writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'app', dependencies: { 'react-native': '*' } }));
  const doctor = doctorOp(() => testStimVersions);
  console.log = () => {};
  process.chdir(project);
  try {
    await runCli(doctor, ['--json', '--platform', 'ios'], { version: '1.2.3' });
    const runs = getProject(realpathSync(project))?.doctorRuns;
    expect(runs?.ios?.version).toBe('1.2.3');
    expect(runs?.android).toBe(undefined);
    expect(Date.now() - Date.parse(runs?.ios?.at ?? '')).toBeLessThan(60_000);
  } finally {
    process.chdir(cwd);
    console.log = originalLog;
    rmSync(project, { recursive: true, force: true });
  }
});

function writeDaemonTick(minutesAgo: number): void {
  const start = Date.now();
  vi.useFakeTimers({ toFake: ['Date'], now: start + minutesAgo * 60_000 });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  writeSnapshot(start);
}

function writeSnapshot(tickAt: number): void {
  mkdirSync(daemonDir(), { recursive: true });
  writeFileSync(
    daemonSnapshotFile(),
    JSON.stringify({
      version: 1,
      pid: process.pid,
      mode: 'on',
      startedAt: new Date(tickAt).toISOString(),
      tickAt: new Date(tickAt).toISOString(),
      intervalMs: 60_000,
    }),
  );
}

async function doctorDaemonFindings(): Promise<{ title: string; code?: string; fix: string }[]> {
  const project = mkdtempSync(join(tmpdir(), 'stim-doctor-daemon-'));
  const cwd = process.cwd();
  const originalLog = console.log;
  writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'monorepo-root' }));
  const logs: string[] = [];
  console.log = (line) => logs.push(String(line));
  process.chdir(project);
  try {
    await runCli(
      doctorOp(() => testStimVersions),
      ['--json'],
      { version: '1.2.3' },
    );
    return JSON.parse(logs.join('\n')).findings.filter(
      (finding: { title: string; code?: string }) =>
        finding.code === 'stimd-not-answering' || /^The stim-daemon (is late|has stopped)/.test(finding.title),
    );
  } finally {
    process.chdir(cwd);
    console.log = originalLog;
    rmSync(project, { recursive: true, force: true });
  }
}

test('doctor reports a stimd that holds the claim and did not answer, in --json and as a finding', async () => {
  const project = mkdtempSync(join(tmpdir(), 'stim-doctor-silent-stimd-'));
  const cwd = process.cwd();
  const originalLog = console.log;
  writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'monorepo-root' }));
  holdDaemonClaim();
  await serveStimdSocket(null);
  const logs: string[] = [];
  console.log = (line) => logs.push(String(line));
  process.chdir(project);
  try {
    await runCli(
      doctorOp(() => testStimVersions),
      ['--json'],
      { version: '1.2.3' },
    );
    const report = JSON.parse(logs.join('\n'));
    expect(report.daemon.unanswered).toEqual({ pid: process.pid, waitedMs: 3000 });
    expect(report.findings.find((finding: { code?: string }) => finding.code === 'stimd-not-answering')).toMatchObject({
      level: 'cost',
    });
  } finally {
    process.chdir(cwd);
    console.log = originalLog;
    rmSync(project, { recursive: true, force: true });
  }
}, 60_000);

test('doctor says nothing new about a stimd that answers', async () => {
  const project = mkdtempSync(join(tmpdir(), 'stim-doctor-answering-stimd-'));
  const cwd = process.cwd();
  const originalLog = console.log;
  writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'monorepo-root' }));
  holdDaemonClaim();
  await serveStimdSocket('{"op":"hello"}');
  const logs: string[] = [];
  console.log = (line) => logs.push(String(line));
  process.chdir(project);
  try {
    await runCli(
      doctorOp(() => testStimVersions),
      ['--json'],
      { version: '1.2.3' },
    );
    const report = JSON.parse(logs.join('\n'));
    expect(report.daemon).not.toHaveProperty('unanswered');
    expect(report.findings.map((finding: { code?: string }) => finding.code)).not.toContain('stimd-not-answering');
  } finally {
    process.chdir(cwd);
    console.log = originalLog;
    rmSync(project, { recursive: true, force: true });
  }
});

test('doctor leaves the registry alone in a directory that is not an app', async () => {
  const project = mkdtempSync(join(tmpdir(), 'stim-doctor-not-app-'));
  const cwd = process.cwd();
  const originalLog = console.log;
  writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'monorepo-root' }));
  const doctor = doctorOp(() => testStimVersions);
  console.log = () => {};
  process.chdir(project);
  try {
    await runCli(doctor, ['--json'], { version: '1.2.3' });
    expect(getProject(realpathSync(project))).toBe(null);
  } finally {
    process.chdir(cwd);
    console.log = originalLog;
    rmSync(project, { recursive: true, force: true });
  }
});

test.skipIf(process.platform === 'win32')(
  'source checkout reads stay responsive and preserve stale dependency and broken Pod findings',
  async () => {
    const project = join(testHome, 'source');
    const pods = join(project, 'ios', 'Pods');
    mkdirSync(pods, { recursive: true });
    mkdirSync(join(project, 'node_modules'));
    writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'app' }));
    writeFileSync(join(project, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3 }));
    writeFileSync(join(project, 'ios', 'Podfile.lock'), 'pods\n');
    writeFileSync(join(pods, 'Manifest.lock'), 'pods\n');
    const broken = join(pods, 'missing-header');
    symlinkSync(join(project, 'missing'), broken);
    const executor = getExecutor();
    setExecutor({
      ...executor,
      runFileAsync(file, args, options) {
        if (file === 'npm') {
          expect(options.timeoutMs).toBe(30_000);
          return executor.runFileAsync(process.execPath, ['-e', 'setTimeout(() => process.exit(1), 200)'], options);
        }
        return executor.runFileAsync(file, args, options);
      },
    });
    try {
      let finished = false;
      const pending = checkMainCheckout(project, { upstream: null }).then((result) => {
        finished = true;
        return result;
      });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(finished).toBe(false);
      const findings = await pending;
      expect(findings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ title: 'The source checkout dependency tree is stale' }),
          expect.objectContaining({
            title: 'The source checkout CocoaPods state has broken links',
            detail: expect.stringContaining(broken),
          }),
        ]),
      );
    } finally {
      resetExecutor();
    }
  },
);

test('doctor --discovered lists the checkouts Stim does not manage, plain doctor only counts them, and above the threshold it suggests automatic discovery or their folder', async () => {
  const project = mkdtempSync(join(tmpdir(), 'stim-doctor-discovery-'));
  const home = mkdtempSync(join(tmpdir(), 'stim-doctor-discovery-home-'));
  process.env.STIM_HOME = home;
  const cwd = process.cwd();
  const logs: string[] = [];
  const originalLog = console.log;
  writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'app' }));
  mkdirSync(join(home, 'maintenance'), { recursive: true });
  const ranAt = Date.UTC(2026, 10, 14);
  writeFileSync(
    join(home, 'maintenance', 'discovery-scan.json'),
    JSON.stringify({
      version: 2,
      ranAt,
      completedAt: ranAt,
      lowScanAt: 0,
      durationMs: 1,
      trigger: 'weekly',
      visited: 10,
      found: [],
      dotFolderFound: [],
      unreadable: [],
      truncated: false,
      truncation: 'none',
    }),
  );
  const gitAt = Date.UTC(2026, 9, 1);
  const find = (name: string, at: number | null) => ({
    path: `/work/dev/${name}`,
    kind: 'untracked',
    folder: '/work/dev',
    adoptable: true,
    evaluatedAt: ranAt,
    dirs: 1,
    measuredDirs: 1,
    failedDirs: 0,
    partialDirs: 0,
    bytes: 6 * 1024 ** 3,
    unreadable: false,
    gitActivityAt: at,
  });
  writeFileSync(
    join(home, 'maintenance', 'discovery-census.json'),
    JSON.stringify({
      version: 2,
      at: ranAt,
      scanRanAt: ranAt,
      roots: [],
      canonicalRoots: [],
      autoDiscover: false,
      pending: false,
      finds: [find('b', null), find('a', gitAt)],
    }),
  );
  const doctor = doctorOp(() => testStimVersions);
  console.log = (msg) => logs.push(String(msg));
  process.chdir(project);
  let plain: string[] = [];
  let unreadable: string[] = [];
  try {
    await runCli(doctor, ['--json'], { version: '1.2.3' });
    const plainFrom = logs.length;
    await runCli(doctor, [], { version: '1.2.3' });
    plain = logs.splice(plainFrom);
    await runCli(doctor, ['--discovered'], { version: '1.2.3' });
    process.env.STIM_MAINTENANCE_AUTO_DISCOVER = '0';
    await runCli(doctor, ['--json'], { version: '1.2.3' });
    writeFileSync(join(home, 'maintenance', 'discovery-census.json'), '{');
    const unreadableFrom = logs.length;
    await runCli(doctor, [], { version: '1.2.3' });
    unreadable = logs.splice(unreadableFrom);
  } finally {
    process.chdir(cwd);
    console.log = originalLog;
    delete process.env.STIM_HOME;
    delete process.env.STIM_MAINTENANCE_AUTO_DISCOVER;
    rmSync(home, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  }
  const payload = JSON.parse(logs[0] ?? '');
  expect(payload.discovery).toMatchObject({
    census: 'read',
    censusCurrent: true,
    groups: [
      {
        folder: '/work/dev',
        kind: 'untracked',
        checkouts: 2,
        bytes: 12 * 1024 ** 3,
        members: [
          { path: '/work/dev/a', gitActivityAt: new Date(gitAt).toISOString() },
          { path: '/work/dev/b', gitActivityAt: null },
        ],
      },
    ],
  });
  const { command } = payload.discovery.groups[0];
  expect(command).toContain('maintenance.managedFolders');
  const suggestion = payload.findings.find(({ code }: { code?: string }) => code === 'auto-discover-suggested');
  expect(suggestion?.fix).toContain('stim settings set maintenance.autoDiscover true --scope machine');
  expect(suggestion?.fix).toContain(command);
  const overridden = JSON.parse(logs.at(-1) ?? '').findings.find(
    ({ code }: { code?: string }) => code === 'auto-discover-suggested',
  );
  expect(overridden?.fix).toContain(
    'STIM_MAINTENANCE_AUTO_DISCOVER=0 in this environment overrides the machine setting',
  );
  const text = logs.slice(1, -1).join('\n');
  expect(text).toContain('/work/dev');
  expect(text).toContain(command);
  expect(text).toContain('2026-10-01');
  const plainText = plain.join('\n');
  expect(plainText).not.toContain('/work/dev/a');
  expect(plainText).not.toContain('Checkouts Stim does not manage hold a lot of build output');
  expect(plainText).not.toContain('maintenance.managedFolders');
  expect(text).toContain('Checkouts Stim does not manage hold a lot of build output');
  expect(plainText).toContain(
    'the last census lists 2 checkouts Stim does not fully manage; `stim doctor --discovered` lists them',
  );
  expect(unreadable.join('\n')).toContain(
    'Stim cannot read what the home folder scan found; `stim doctor --discovered` says why',
  );
});

describe('doctor on a stimd whose last tick is late', () => {
  test('that answers reports late ticks and never names kill', async () => {
    holdDaemonClaim();
    await serveStimdSocket('{"op":"hello"}');
    writeDaemonTick(10);
    const found = await doctorDaemonFindings();
    expect(found.map((finding) => finding.title)).toEqual(['The stim-daemon is late with its ticks']);
    expect(found[0]?.fix).not.toMatch(/kill/);
  });

  test('that does not answer reports only the not-answering finding, with the end command and the claim pid', async () => {
    holdDaemonClaim();
    await serveStimdSocket(null);
    writeDaemonTick(10);
    const found = await doctorDaemonFindings();
    expect(found.map((finding) => finding.code)).toEqual(['stimd-not-answering']);
    expect(found[0]?.fix).toContain(
      process.platform === 'win32' ? `taskkill /PID ${process.pid} /F` : `kill -9 ${process.pid}`,
    );
  }, 60_000);

  test('that ticks while the probe is pending names no kill', async () => {
    holdDaemonClaim();
    await serveStimdSocket(null, () => writeSnapshot(Date.now()));
    writeDaemonTick(10);
    const found = await doctorDaemonFindings();
    expect(found.map((finding) => finding.code)).toEqual(['stimd-not-answering']);
    expect(found[0]?.fix).not.toMatch(/kill/);
  }, 60_000);

  test('that does not answer but ticked a minute ago names no kill', async () => {
    holdDaemonClaim();
    await serveStimdSocket(null);
    writeDaemonTick(1);
    const found = await doctorDaemonFindings();
    expect(found.map((finding) => finding.code)).toEqual(['stimd-not-answering']);
    expect(found[0]?.fix).not.toMatch(/kill/);
  }, 60_000);
});

test.skipIf(process.platform !== 'darwin')(
  'doctor reports a packaged helper digest mismatch without rewriting it',
  async () => {
    const checked = vi
      .spyOn(historyHelper, 'checkHistoryHelper')
      .mockReturnValue({ ok: false, kind: 'digest', reason: 'fixture digest mismatch' });
    const project = mkdtempSync(join(tmpdir(), 'stim-doctor-history-'));
    writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'monorepo-root' }));
    const cwd = process.cwd();
    const originalLog = console.log;
    const logs: string[] = [];
    console.log = (line) => logs.push(String(line));
    process.chdir(project);
    try {
      await runCli(
        doctorOp(() => testStimVersions),
        ['--json'],
        { version: '1.2.3' },
      );
      const payload: { findings: Finding[] } = JSON.parse(logs.join('\n'));
      expect(payload.findings.find(({ title }) => title === 'FSEvents helper digest mismatch')).toMatchObject({
        level: 'cost',
        detail: expect.stringContaining('fixture digest mismatch'),
        fix: expect.stringContaining('scripts/fetch-fsevents.mjs'),
      });
    } finally {
      process.chdir(cwd);
      console.log = originalLog;
      checked.mockRestore();
      rmSync(project, { recursive: true, force: true });
    }
  },
);
