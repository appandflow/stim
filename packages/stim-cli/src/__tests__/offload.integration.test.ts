import assert from 'node:assert';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setExecutor, resetExecutor } from '../exec.ts';
import * as buildMachines from '../offload/build-machines.ts';
import {
  buildPlacementSettings,
  missingPackageManagerRemedy,
  prebuildFailedRemedy,
  workerBuildFailedRemedy,
  workerFailureReason,
  requireLocalBuild,
  resolveBuildMachine,
  resolveBuildPlacement,
} from '../build-placement.ts';
import { withAmbientContext } from '@stim-cli/core';
import { testContext } from './_context.ts';
import { readBuildAreas, readWorkspaceState } from '@stim-cli/core/state';
import type { MachineCapacity, BuildMachineCredential } from '@stim-cli/core/state';
import {
  BuildConnection,
  chooseBuildMachine,
  offloadBuild,
  machineNotes,
  machineProblems,
  offerProblems,
  offloadPlacement,
  pickOffer,
  remotePhaseText,
  type BuildOffer,
} from '../offload/client.ts';
import {
  androidRequirements,
  sdkDownloadDisabled,
  type BuildTarget,
  type IosToolchain,
  type WorkerToolchain,
  type XcodeApp,
} from '../engine/toolchain.ts';
import { toolchainMismatches, toolchainNotes } from '../offload/toolchain.ts';

const RUNTIME = 'com.apple.CoreSimulator.SimRuntime.iOS-27-0';
const replayInputs = (ignored: string[]) => ({
  sources: [],
  ignored,
  schema: 2,
  env: { set: {}, absent: [] },
  native: 'tracked' as const,
  layout: { projectPath: null, gradleRoot: null, module: null },
  runtime: { node: '22.22', evaluator: '0'.repeat(64), packages: {} },
});

const LOCAL: IosToolchain = {
  stimBuild: 'b1',
  compat: 1,
  arch: 'arm64',
  xcode: 'Xcode 27.0 / Build version 27A266a',
  simulatorSdk: '27.0',
  cocoapods: '1.16.2',
};

const IOS: BuildTarget = { platform: 'ios', local: LOCAL, runtime: RUNTIME, cocoapodsPinned: false };

const ANDROID: BuildTarget = {
  platform: 'android',
  local: { stimBuild: 'b1', compat: 1, arch: 'arm64', jdk: '17' },
  requires: { ndk: '27.1.12297006', buildTools: '37.0.0', compileSdk: '37' },
};

const SDK = { ndk: ['27.1.12297006'], buildTools: ['37.0.0'], platforms: ['android-36', 'android-37.0'] };

function offer(
  overrides: Omit<Partial<BuildOffer>, 'toolchain'> & { toolchain?: Partial<WorkerToolchain> } = {},
): BuildOffer {
  return {
    capacity: capacity(),
    warm: { checkout: false, dependencies: false, build: false },
    ...overrides,
    toolchain: {
      ...LOCAL,
      macosSdk: '27.0',
      bundler: 'Bundler version 4.0.8',
      runtimes: [RUNTIME],
      jdk: '17',
      androidSdk: SDK,
      ...overrides.toolchain,
    },
  };
}

const IDLE: MachineCapacity = { cpus: 10, loadPerCore: 0.3, builds: 0, maxBuilds: 3, maxLoadPerCore: 2 };

function capacity(overrides: Partial<BuildOffer['capacity']> = {}): BuildOffer['capacity'] {
  return {
    running: 0,
    max: 1,
    diskFreeBytes: 500 * 1024 ** 3,
    minDiskFreeBytes: 10 * 1024 ** 3,
    cpus: 10,
    loadPerCore: 0.2,
    builds: 0,
    maxBuilds: 0,
    maxLoadPerCore: 2,
    declined: null,
    ...overrides,
  };
}

describe('pickOffer', () => {
  const pick = (
    offers: Array<BuildOffer | null>,
    { selected = 'auto', here = { ...IDLE, builds: 3 } }: { selected?: string; here?: MachineCapacity } = {},
    target: BuildTarget = IOS,
  ) =>
    pickOffer({
      selected,
      here,
      target,
      offers: offers.map((each, index) => ({ machine: `mac${index}`, offer: each, failure: 'unreachable' })),
    });

  it('prefers the busy checkout over a warm copy and an older peer, retaining old capacity refusals', () => {
    const loaded = capacity({ running: 1, loadPerCore: 8 });
    const offers = [
      offer(),
      offer({ area: 'warm' }),
      offer({ area: 'busy', capacity: loaded }),
      offer({ capacity: { ...loaded, declined: 'all build slots busy' } }),
    ];
    expect(pick(offers).order).toEqual([2, 1, 0]);
    expect(pick(offers, { selected: 'mac2' }).order).toEqual([2]);
  });

  it.each([
    { selected: 'mac0', localEnabled: true, order: [0] },
    { selected: 'remote-only', localEnabled: false, order: [1, 0] },
    { selected: 'remote', localEnabled: true, order: [1] },
  ])(
    'with --remote $selected, tries machines $order when the first is busy and can be waited for',
    ({ selected, localEnabled, order }) => {
      const busy = offer({ area: 'cold', waits: true, capacity: capacity({ declined: 'all 1 build slots busy' }) });
      const offers = [busy, offer()].map((each, index) => ({ machine: `mac${index}`, offer: each }));
      expect(pickOffer({ here: IDLE, target: IOS, selected, localEnabled, offers }).order).toEqual(order);
    },
  );

  it.each([
    ['windows', 'win32'],
    ['linux', 'linux'],
  ] as const)(
    'places %s builds only on matching workers with a free build slot, independent of client architecture',
    (platform, os) => {
      const target: BuildTarget = { platform, local: LOCAL };
      const toolchain = { os, arch: 'x64' };
      const offers = [
        offer({ toolchain: { os: 'darwin' } }),
        offer({ toolchain, capacity: capacity({ running: 1, declined: 'all build slots busy' }) }),
        offer({ toolchain }),
      ];
      expect(pick(offers, {}, target).order).toEqual([2]);
      expect(pick(offers, { selected: 'mac0' }, target).order).toEqual([]);
    },
  );

  it('refuses any toolchain difference, a missing runtime, a busy machine and a full disk in either mode', () => {
    for (const selected of ['auto', 'remote'] as const) {
      for (const refused of [
        offer({ toolchain: { xcode: 'Xcode 26.4' } }),
        offer({ toolchain: { simulatorSdk: '27.1' } }),
        offer({ toolchain: { arch: 'x64' } }),
        offer({ toolchain: { runtimes: ['com.apple.CoreSimulator.SimRuntime.iOS-26-5'] } }),
        offer({ capacity: capacity({ running: 1, declined: 'already running 1 offloaded build(s), its limit' }) }),
        offer({ capacity: capacity({ loadPerCore: 8.2, builds: 2, declined: 'load at or above 2/core' }) }),
        offer({ capacity: capacity({ diskFreeBytes: 1024 ** 3, declined: '1.0 GB free, builds need 10.0 GB' }) }),
        offer({ capacity: { running: 1, max: 1, diskFreeBytes: null, minDiskFreeBytes: 0 } }),
      ]) {
        expect(pick([refused], { selected }).order).toEqual([]);
      }
    }
  });

  it('needs Bundler there when the Gemfile.lock pins CocoaPods, and compares the global CocoaPods otherwise', () => {
    const PINNED: BuildTarget = { ...IOS, cocoapodsPinned: true };
    const codes = (offered: BuildOffer, target: BuildTarget, named = false) =>
      offerProblems(offered, target, named).map((problem) => problem.code);
    expect(codes(offer({ toolchain: { cocoapods: '1.17.0' } }), PINNED)).toEqual([]);
    expect(codes(offer({ toolchain: { cocoapods: '1.17.0', bundler: null } }), PINNED)).toEqual(['bundler']);
    expect(codes(offer({ toolchain: { bundler: null } }), IOS)).toEqual([]);
    expect(codes(offer({ toolchain: { cocoapods: '1.17.0' } }), IOS)).toEqual(['cocoapods']);
    expect(codes(offer({ toolchain: { cocoapods: null } }), IOS)).toEqual(['cocoapods']);
    expect(codes(offer({ toolchain: { cocoapods: null } }), { ...IOS, native: 'xcode' })).toEqual([]);
    expect(
      codes(offer({ toolchain: { cocoapods: '1.17.0' } }), { ...IOS, local: { ...LOCAL, cocoapods: null } }),
    ).toEqual([]);
    expect(codes(offer({ toolchain: { cocoapods: '1.17.0' } }), IOS, true)).toEqual([]);
    expect(codes(offer({ toolchain: { cocoapods: null } }), IOS, true)).toEqual([]);
  });

  it('ranks what a machine holds warm ahead of remote.machines order, while its slot and load still gate it', () => {
    const cold = offer();
    const built = { checkout: true, dependencies: false, build: true };
    const warm = offer({ warm: built });
    const sibling = offer({ warm: { checkout: false, dependencies: false, build: false, project: true } });
    const installed = offer({ warm: { checkout: true, dependencies: true, build: false } });
    const copy = offer({ area: 'warm' });
    const completed = offer({ area: 'warm', warm: built });
    const busy = offer({ area: 'busy' });
    expect(pick([installed, sibling, copy, completed, busy]).order).toEqual([4, 3, 2, 0, 1]);
    const ranked = pick([cold, sibling, null, warm]);
    expect({ order: ranked.order, reasons: ranked.reasons }).toEqual({
      order: [3, 1, 0],
      reasons: ['mac2: unreachable'],
    });
    expect(ranked.candidates.find(({ machine }) => machine === 'mac3')).toMatchObject({
      code: 'accepted',
      warmth: 'checkout',
      msg: expect.stringContaining('this checkout last built ios there'),
    });
    expect(ranked.candidates.find(({ machine }) => machine === 'mac0')).not.toHaveProperty('warmth');
    expect(pick([cold, installed, sibling]).order).toEqual([1, 2, 0]);
    const full = offer({
      warm: built,
      capacity: capacity({ running: 1, declined: 'already running 1 offloaded build(s), its limit' }),
    });
    const saturated = offer({ warm: built, capacity: capacity({ loadPerCore: 2 }) });
    expect(pick([cold, full]).order).toEqual([0]);
    expect(pick([cold, saturated]).order).toEqual([0]);
    const loaded = offer({ capacity: capacity({ loadPerCore: 1.4 }) });
    const older = offer({ capacity: { running: 0, max: 1, diskFreeBytes: null, minDiskFreeBytes: 0 } });
    expect(pick([older, loaded, cold]).order).toEqual([0, 1, 2]);
  });
});

test("an Exact build skips a machine that lacks Exact's toolchain and names the command that installs it", () => {
  const pins = { exact2: 'a'.repeat(40), bun: '1.4.2', rust: '1.97.0', checkout: 'exact2', url: null };
  const EXACT: BuildTarget = {
    ...IOS,
    runtime: null,
    plugin: { id: 'exact', package: '@stim-cli/plugin-exact', version: '1.0.0', pins },
  };
  const missing = [{ reason: 'no Bun 1.4.2 at ~/.bun-1.4.2', commands: ['install-bun'] }];
  const offers = (each: BuildOffer['plugin']) => [{ machine: 'mini', offer: offer({ plugin: each }) }];
  const refused = pickOffer({ here: IDLE, target: EXACT, offers: offers({ missing }) });
  expect(refused.order).toEqual([]);
  expect(refused.reasons).toEqual(['mini: no Bun 1.4.2 at ~/.bun-1.4.2 there (install: install-bun)']);
  expect(pickOffer({ here: IDLE, target: EXACT, offers: offers({ missing: [] }) }).order).toEqual([0]);
  expect(offerProblems(offer({ plugin: { missing }, toolchain: { cocoapods: null } }), EXACT)).toHaveLength(1);
});

test("a plugin's build skips a machine that lacks its toolchain under the generic plugin code", () => {
  const FIXTURE: BuildTarget = {
    ...IOS,
    runtime: null,
    plugin: { id: 'fixture', package: '@stim-cli/plugin-fixture', version: '1.2.3', pins: {} },
  };
  const missing = [{ reason: 'no fixture tool 1.0', commands: ['install-fixture-tool'] }];
  const lacking = offer({ plugin: { missing }, toolchain: { cocoapods: null } });
  expect(offerProblems(lacking, FIXTURE)).toEqual([
    {
      code: 'plugin',
      reason: 'no fixture tool 1.0 there (install: install-fixture-tool)',
      commands: ['install-fixture-tool'],
      lead: "install the fixture plugin's fixture tool 1.0",
    },
  ]);
  const { candidates } = pickOffer({ here: IDLE, target: FIXTURE, offers: [{ machine: 'mini', offer: lacking }] });
  expect(candidates).toEqual([expect.objectContaining({ machine: 'mini', code: 'plugin-tools' })]);
});

test("an installed plugin's build skips a machine without the client's version and names what the commands fix", () => {
  const INSTALLED: BuildTarget = {
    ...IOS,
    runtime: null,
    plugin: { id: 'fixture', package: 'stim-plugin-fixture', version: '1.2.3', integrity: 'sha512-x', pins: {} },
  };
  const missing = [
    {
      reason: 'has stim-plugin-fixture 1.0.0, not 1.2.3',
      fix: 'add stim-plugin-fixture 1.2.3',
      commands: ['stim plugin add stim-plugin-fixture@1.2.3'],
    },
  ];
  const lacking = offer({ plugin: { missing }, toolchain: { cocoapods: null } });
  expect(offerProblems(lacking, INSTALLED)).toEqual([
    {
      code: 'plugin',
      reason:
        'the build machine has stim-plugin-fixture 1.0.0, not 1.2.3 (add stim-plugin-fixture 1.2.3: stim plugin add stim-plugin-fixture@1.2.3)',
      commands: ['stim plugin add stim-plugin-fixture@1.2.3'],
      lead: 'add stim-plugin-fixture 1.2.3',
    },
  ]);
  const { candidates } = pickOffer({ here: IDLE, target: INSTALLED, offers: [{ machine: 'mini', offer: lacking }] });
  expect(candidates).toEqual([expect.objectContaining({ machine: 'mini', code: 'plugin-tools' })]);
});

describe('pickOffer for an Xcode the worker does not select', () => {
  const app = (name: string, version: string, build: string, checks: Partial<XcodeApp> = {}): XcodeApp => ({
    path: `/Applications/${name}.app`,
    version,
    build,
    ...checks,
  });
  const clt = { xcode: null, simulatorSdk: null, runtimes: [], developerDir: '/Library/Developer/CommandLineTools' };
  const problems = (toolchain: Partial<WorkerToolchain>) => offerProblems(offer({ toolchain }), IOS);
  const select = (name: string) => `sudo xcode-select -s /Applications/${name}.app/Contents/Developer`;

  it('selects the newest Xcode when none has this machine build, and quotes a path with a space', () => {
    const found = problems({ ...clt, xcodeApps: [app('Xcode 26.4', '26.4', 'x'), app('Xcode 26.5', '26.5', 'y')] });
    expect(found[0]?.commands).toEqual(["sudo xcode-select -s '/Applications/Xcode 26.5.app/Contents/Developer'"]);
  });

  it('adds the license and first-launch commands only for the checks that failed', () => {
    const commands = (checks: Partial<XcodeApp>) =>
      problems({ ...clt, xcodeApps: [app('Xcode-27.0', '27.0', '27A266a', checks)] })[0]?.commands;
    expect(commands({ license: true, firstLaunch: true })).toEqual([select('Xcode-27.0')]);
    expect(commands({ license: false, firstLaunch: true })).toEqual([
      select('Xcode-27.0'),
      'sudo xcodebuild -license accept',
    ]);
    expect(commands({ license: true, firstLaunch: false })).toEqual([
      select('Xcode-27.0'),
      'sudo xcodebuild -runFirstLaunch',
    ]);
    expect(commands({ license: false, firstLaunch: false })).toEqual([
      select('Xcode-27.0'),
      'sudo xcodebuild -license accept && sudo xcodebuild -runFirstLaunch',
    ]);
    const selected = problems({
      xcode: null,
      simulatorSdk: null,
      developerDir: '/Applications/Xcode-27.0.app/Contents/Developer',
      xcodeApps: [app('Xcode-27.0', '27.0', '27A266a', { license: false, firstLaunch: true })],
    });
    expect(selected[0]).toMatchObject({
      reason: 'no Xcode there: Xcode-27.0.app is selected but not set up',
      commands: ['sudo xcodebuild -license accept'],
    });
  });

  it('diagnoses a worker that builds the macOS app itself without comparing it with this machine', () => {
    const onWorker: BuildTarget = {
      platform: 'macos',
      runsOnWorker: true,
      local: { stimBuild: 'b1', compat: 1, arch: 'arm64', xcode: null, macosSdk: null },
    };
    const found = toolchainMismatches(
      onWorker,
      offer({ toolchain: { ...clt, xcodeApps: [app('Xcode-26.5', '26.5', 'y')] } }).toolchain,
    );
    expect(found).toEqual([
      expect.objectContaining({
        code: 'xcode',
        reason: 'no Xcode there: xcode-select points at Command Line Tools',
        commands: [select('Xcode-26.5')],
      }),
    ]);
  });

  it('asks for the Xcode of this machine to be installed when the worker has none', () => {
    expect(problems({ ...clt, xcodeApps: [] })).toEqual([
      {
        code: 'xcode',
        reason: 'no Xcode there',
        commands: ['xcodes install 27.0'],
        lead: 'install Xcode 27.0 (from the App Store, or with xcodes), then run stim doctor again',
      },
      expect.objectContaining({ code: 'runtime', followsFrom: 'xcode' }),
    ]);
  });

  it('selects the installed Xcode that matches when the selected one is another version', () => {
    const found = problems({
      xcode: 'Xcode 26.4 / Build version 26A1',
      simulatorSdk: '27.0',
      developerDir: '/Applications/Xcode-26.4.app/Contents/Developer',
      xcodeApps: [app('Xcode-26.4', '26.4', '26A1'), app('Xcode-27.0', '27.0', '27A266a')],
    });
    expect(found).toEqual([
      expect.objectContaining({ code: 'xcode', commands: [select('Xcode-27.0')], lead: 'select Xcode-27.0' }),
    ]);
  });
});

describe('pickOffer for Android', () => {
  const pickAndroid = (each: BuildOffer) =>
    pickOffer({ selected: 'remote', here: IDLE, target: ANDROID, offers: [{ machine: 'mac0', offer: each }] })
      .order[0] ?? null;

  describe('a JDK of another major than the worker default', () => {
    const jdkProblems = (toolchain: Partial<WorkerToolchain>) => offerProblems(offer({ toolchain }), ANDROID);

    it('is refused with the install command of the worker OS when no installed JDK matches', () => {
      for (const [os, command] of [
        ['darwin', 'brew install --cask zulu@17'],
        ['linux', 'sudo apt install openjdk-17-jdk-headless'],
        ['win32', 'winget install EclipseAdoptium.Temurin.17.JDK'],
      ] as const) {
        expect(jdkProblems({ jdk: '25', jdks: ['25'], os })).toEqual([
          {
            code: 'jdk',
            reason: 'JDK 25 there, 17 here',
            commands: [command],
            lead: 'install JDK 17; Stim uses it automatically, no restart needed',
          },
        ]);
      }
    });
  });

  describe('a client without a JDK', () => {
    const noJdk: BuildTarget = { ...ANDROID, local: { ...ANDROID.local, jdk: null } };
    const pickNoJdk = (each: BuildOffer) =>
      pickOffer({ selected: 'remote', here: IDLE, target: noJdk, offers: [{ machine: 'mac0', offer: each }] })
        .order[0] ?? null;

    it("takes the worker's JDK, whatever its major, as the build's JDK and says so", () => {
      const worker = offer({ toolchain: { jdk: '21', jdks: ['21'] } });
      expect(pickNoJdk(worker)).toBe(0);
      expect(offerProblems(worker, noJdk)).toEqual([]);
      expect(toolchainNotes(noJdk, worker.toolchain)).toEqual([
        { code: 'jdk', reason: 'this machine has no JDK, so the build runs on JDK 21 there' },
      ]);
    });
  });

  describe('a package the worker lacks', () => {
    const missingNdk = { androidSdk: { ...SDK, ndk: ['27.0.12077973'] } };

    it('is a note, and the build goes there, when its SDK licenses are accepted', () => {
      const accepted = offer({ toolchain: { ...missingNdk, androidLicenses: true } });
      expect(pickAndroid(accepted)).toBe(0);
      expect(offerProblems(accepted, ANDROID)).toEqual([]);
      expect(toolchainNotes(ANDROID, accepted.toolchain)).toEqual([
        {
          code: 'ndk',
          reason: 'NDK 27.1.12297006 is not installed there; Gradle downloads it on the first build (about 1-2 GB)',
          lead: 'install the package now so the first build does not download it',
          commands: ['sdkmanager "ndk;27.1.12297006"'],
        },
      ]);
      const everything = offer({
        toolchain: { androidSdk: { ndk: [], buildTools: [], platforms: [] }, androidLicenses: true },
      });
      expect(toolchainNotes(ANDROID, everything.toolchain).map((note) => note.code)).toEqual([
        'ndk',
        'build-tools',
        'compile-sdk',
      ]);
      expect(offerProblems(everything, ANDROID)).toEqual([]);
    });

    it('reports a note only for a machine that would take the build', () => {
      const accepted = offer({ toolchain: { ...missingNdk, androidLicenses: true } });
      expect(machineNotes(accepted, [ANDROID])).toHaveLength(1);
      expect(
        machineNotes(offer({ toolchain: { ...missingNdk, androidLicenses: true, jdk: '21' } }), [ANDROID]),
      ).toEqual([]);
    });

    it('quotes an SDK path the shell would split', () => {
      const spaced = offer({
        toolchain: { ...missingNdk, androidLicenses: false, androidHome: "/Users/First Last/O'Neil/sdk" },
      });
      expect(offerProblems(spaced, ANDROID)[0]?.commands).toEqual([
        "'/Users/First Last/O'\\''Neil/sdk/cmdline-tools/latest/bin/sdkmanager' --licenses",
        "'/Users/First Last/O'\\''Neil/sdk/cmdline-tools/latest/bin/sdkmanager' \"ndk;27.1.12297006\"",
      ]);
    });

    it('stays a blocker when the project turns the SDK download off', () => {
      const off = { ...ANDROID, requires: { ...ANDROID.requires, sdkDownload: false } };
      const accepted = offer({ toolchain: { ...missingNdk, androidLicenses: true } });
      expect(offerProblems(accepted, off)).toEqual([
        {
          code: 'ndk',
          reason: 'no NDK 27.1.12297006 there, and the project sets android.builder.sdkDownload=false',
          commands: ['sdkmanager "ndk;27.1.12297006"'],
          lead: 'install the package into the Android SDK stim-server uses (its ANDROID_HOME, else the default SDK location)',
        },
      ]);
      expect(toolchainNotes(off, accepted.toolchain)).toEqual([]);
    });
  });

  it('reads android.builder.sdkDownload=false from the project gradle.properties', () => {
    expect(sdkDownloadDisabled('org.gradle.jvmargs=-Xmx2g\nandroid.builder.sdkDownload=false\n')).toBe(true);
    expect(sdkDownloadDisabled('android.builder.sdkDownload = FALSE')).toBe(true);
    expect(sdkDownloadDisabled('android.builder.sdkDownload=true')).toBe(false);
    expect(sdkDownloadDisabled('# android.builder.sdkDownload=false')).toBe(false);
    const project = mkdtempSync(join(tmpdir(), 'stim-sdk-download-'));
    try {
      expect(androidRequirements(project).sdkDownload).toBeUndefined();
      mkdirSync(join(project, 'android'));
      writeFileSync(join(project, 'android', 'gradle.properties'), 'android.builder.sdkDownload=false\n');
      expect(androidRequirements(project).sdkDownload).toBe(false);
      expect(androidRequirements(project, join(project, 'elsewhere')).sdkDownload).toBeUndefined();
    } finally {
      rmSync(project, { recursive: true, force: true });
    }
  });
});

describe('macOS build compatibility', () => {
  const target: BuildTarget = {
    platform: 'macos',
    local: { stimBuild: 'b1', compat: 1, arch: 'arm64', xcode: LOCAL.xcode, macosSdk: '27.0' },
  };
  describe('for an app that runs on the worker that builds it', () => {
    const onWorker: BuildTarget = { ...target, runsOnWorker: true };
    const other = { arch: 'x64', xcode: 'Xcode 27.1 / Build version 27A9275', macosSdk: '27.1' };

    it('needs no Xcode, macOS SDK or CPU match with this Mac', () => {
      expect(toolchainMismatches(onWorker, offer({ toolchain: other }).toolchain)).toEqual([]);
      expect(toolchainMismatches(target, offer({ toolchain: other }).toolchain).map((problem) => problem.code)).toEqual(
        ['arch', 'xcode', 'macos-sdk'],
      );
    });

    it('still needs a Mac and a worker with Xcode and a macOS SDK', () => {
      expect(toolchainMismatches(onWorker, offer({ toolchain: { os: 'linux' } }).toolchain)).toEqual([
        { code: 'platform', reason: expect.stringContaining('macOS') },
      ]);
      expect(toolchainMismatches(onWorker, offer({ toolchain: { xcode: null, macosSdk: null } }).toolchain)).toEqual([
        { code: 'xcode', reason: 'no Xcode there' },
        { code: 'macos-sdk', reason: 'no macOS SDK there' },
      ]);
    });
  });
});

describe('a client without Xcode', () => {
  const noXcode: BuildTarget = {
    ...IOS,
    local: { ...LOCAL, arch: 'x64', xcode: null, simulatorSdk: null, cocoapods: null },
  };
  const hosted: BuildTarget = { ...noXcode, local: { ...noXcode.local, arch: 'arm64' } };

  it('still refuses a different CPU, a missing runtime and a worker without Xcode', () => {
    expect(toolchainMismatches(noXcode, offer({ toolchain: { compat: 9 } }).toolchain).map((p) => p.code)).toEqual([
      'arch',
    ]);
    expect(toolchainMismatches(hosted, offer({ toolchain: { runtimes: [] } }).toolchain).map((p) => p.code)).toEqual([
      'runtime',
    ]);
    expect(
      toolchainMismatches(hosted, offer({ toolchain: { xcode: null, simulatorSdk: null } }).toolchain).map(
        (p) => p.reason,
      ),
    ).toEqual(['no Xcode there', 'no simulator SDK there']);
  });
});

describe('a worker that is not a Mac', () => {
  const linux = offer({
    toolchain: {
      os: 'linux',
      arch: 'x64',
      xcode: null,
      simulatorSdk: null,
      macosSdk: null,
      cocoapods: null,
      runtimes: [],
    },
  }).toolchain;

  it('is judged for doctor on the platforms it can build, naming the platform of each reason', () => {
    const offerFrom = (toolchain: Partial<BuildOffer['toolchain']>, capacityOver = {}) =>
      offer({ toolchain: { ...linux, ...toolchain }, capacity: capacity(capacityOver) });
    expect(machineProblems(offerFrom({}), [IOS, ANDROID])).toEqual([]);
    expect(machineProblems(offerFrom({ jdk: '21' }), [IOS, ANDROID])).toEqual([
      { code: 'jdk', reason: expect.stringMatching(/^Android: JDK 21 there/) },
    ]);
    expect(machineProblems(offerFrom({}), [IOS]).map((problem) => problem.code)).toEqual(['platform']);
    expect(
      machineProblems(offerFrom({}, { declined: 'all slots busy' }), [IOS, ANDROID]).filter((p) => p.code === 'busy'),
    ).toHaveLength(1);
  });
});

describe('explicit build placement', () => {
  it.each([
    [undefined, undefined, undefined, 'auto'],
    [undefined, undefined, 'mini', 'mini'],
    [undefined, 'local', 'mini', 'local'],
    ['auto', 'local', 'mini', 'auto'],
    ['mini:8443', 'local', 'auto', 'mini:8443'],
    [undefined, '  ', 'local', 'local'],
    [' AUTO ', 'mini', 'local', 'auto'],
    [' Remote-Only ', 'mini', 'local', 'remote-only'],
  ])('resolves flag %s, env %s and setting %s without losing precedence', (flag, env, setting, expected) => {
    expect(resolveBuildMachine(flag, env, setting)).toBe(expected);
  });

  it('remote-only never lets a build fall back to this machine, remote does', () => {
    withAmbientContext(testContext(), () => {
      expect(() => requireLocalBuild('remote-only', 'mini: busy')).toThrow(
        expect.objectContaining({ code: 'STIM_OFFLOAD_REFUSED', message: expect.stringContaining('mini: busy') }),
      );
      expect(() => requireLocalBuild('remote')).not.toThrow();
      expect(() => requireLocalBuild('auto')).not.toThrow();
      expect(() => requireLocalBuild('local')).not.toThrow();
    });
  });
});

describe('strict client routing', () => {
  let root: string;
  const credentials = ['mini', 'other'].map((machine): BuildMachineCredential => ({
    machine,
    transport: 'tailscale',
    address: machine,
    state: 'approved',
    requestedAt: '2026-10-13T00:00:00.000Z',
    serverKey: 'K'.repeat(42) + 'A',
    deviceId: machine,
  }));

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'stim-strict-client-'));
    process.env.STIM_HOME = join(root, 'home');
    mkdirSync(join(root, '.git'));
    setExecutor({
      runFile: (_file, args) =>
        args?.includes('--git-common-dir') ? join(root, '.git') : args?.includes('ls-files') ? '' : root,
    });
    vi.spyOn(buildMachines, 'resolveEndpoint').mockImplementation(async (credential) => ({
      url: credential.machine,
      servername: credential.machine,
      host: credential.machine,
    }));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    resetExecutor();
    delete process.env.STIM_HOME;
    rmSync(root, { recursive: true, force: true });
  });

  const choose = () =>
    chooseBuildMachine({
      projectRoot: root,
      selected: 'mini',
      target: IOS,
      here: IDLE,
      machines: credentials,
      note: () => {},
    });

  it.each(['start'])('strict %s failure closes the chosen worker without trying another', async (failedMethod) => {
    const request = vi.fn<BuildConnection['request']>().mockImplementation(async (method) => {
      if (method === 'job.start') return { result: { job: 'job-1' } };
      if (method === 'build.offer') return { result: offer({ capacity: capacity({ loadPerCore: 1.5 }) }) };
      if (method === `build.${failedMethod}`) return { error: { code: 'busy', message: 'cannot take this build' } };
      return { result: {} };
    });
    const close = vi.fn<() => void>();
    const connection = Object.assign(Object.create(BuildConnection.prototype), {
      host: [],
      request,
      close,
      onProgress: () => {},
    }) as BuildConnection;
    const open = vi.spyOn(BuildConnection, 'open').mockResolvedValue(connection);
    const choice = await choose();
    assert(typeof choice !== 'string');
    expect(choice.runnersUp).toEqual([]);
    const outcome = await offloadBuild({
      choice,
      expectedFingerprint: 'fingerprint',
      fingerprintInputs: async () => replayInputs([]),
      request: {
        platform: 'ios',
        runtime: RUNTIME,
        configuration: null,
        scheme: null,
        iosProjectPath: 'ios',
        isExpo: false,
        optimizations: {},
      },
      stagingDir: join(root, 'staging'),
      onPhase: () => {},
      onEnter: () => {},
      onRecord: () => {},
      note: () => {},
    });
    expect(outcome).toEqual({ ok: false, machine: 'mini', reason: `${failedMethod}: busy: cannot take this build` });
    expect(readBuildAreas(readWorkspaceState(root))).toEqual([
      {
        machine: 'mini',
        repo: expect.stringMatching(/-[0-9a-f]{12}$/),
        checkout: realpathSync(root),
        device: statSync(root).dev,
      },
    ]);
    expect(open.mock.calls.map(([endpoint]) => endpoint.url)).toEqual(['mini']);
    expect(close).toHaveBeenCalled();
  });

  it('says in a heartbeat how long the worker printed no build output, once past the threshold', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => void vi.useRealTimers());
    const start = Date.now();
    let listener: ((event: Record<string, unknown>) => void) | null = null;
    const at = (minutes: number, event: Record<string, unknown>) => {
      vi.setSystemTime(start + minutes * 60_000);
      listener?.({ job: 'job-1', ...event });
    };
    const request = vi.fn<BuildConnection['request']>().mockImplementation(async (method) => {
      if (method === 'job.start') return { result: { job: 'job-1' } };
      if (method === 'build.offer') return { result: offer({ capacity: capacity({ loadPerCore: 1.5 }) }) };
      if (method === 'build.sync') return { result: { missing: [] } };
      if (method === 'build.start') {
        setTimeout(() => {
          at(1, { record: { src: 'build', level: 'info', msg: 'Build complete! (93.69 secs.)' } });
          at(5, { phase: 'build', msg: '  build       still compiling (5m00s)' });
          at(7, { phase: 'build', msg: '  build       still compiling (7m00s)' });
          at(7, { phase: 'build', msg: 'resolving native modules' });
          at(8, { outcome: { ok: false, code: 'worker-failed', message: 'stopped' } });
        });
        return { result: { job: 'job-1' } };
      }
      return { result: {} };
    });
    const connection = Object.assign(Object.create(BuildConnection.prototype), {
      host: [],
      request,
      close: vi.fn<() => void>(),
      watch: () => {},
      onProgress: (next: typeof listener) => (listener = next ?? listener),
    });
    vi.spyOn(BuildConnection, 'open').mockResolvedValue(connection);
    const choice = await choose();
    assert(typeof choice !== 'string');
    const phases: string[] = [];
    await offloadBuild({
      choice,
      expectedFingerprint: 'fingerprint',
      fingerprintInputs: async () => replayInputs([]),
      request: {
        platform: 'ios',
        runtime: RUNTIME,
        configuration: null,
        scheme: null,
        iosProjectPath: 'ios',
        isExpo: false,
        optimizations: {},
      },
      stagingDir: join(root, 'staging'),
      onPhase: (name, msg) => phases.push(remotePhaseText(name, msg, 'mini')),
      onEnter: () => {},
      onRecord: () => {},
      note: () => {},
    });
    expect(phases.slice(1)).toEqual([
      'still compiling (5m00s) (on mini)',
      'still compiling (7m00s); no build output for 6m00s, last line: "Build complete! (93.69 secs.)" (on mini)',
      'resolving native modules (on mini)',
    ]);
  });

  it('forwards candidate remedy when fingerprintInputs refuses with uncertain and remedy', async () => {
    const connection = Object.assign(Object.create(BuildConnection.prototype), {
      host: [],
      request: vi.fn<BuildConnection['request']>().mockImplementation(async (method) => {
        if (method === 'job.start') return { result: { job: 'job-1' } };
        if (method === 'build.offer') return { result: offer({ capacity: capacity({ loadPerCore: 1.5 }) }) };
        return { result: {} };
      }),
      close: vi.fn<() => void>(),
      watch: () => {},
      onProgress: () => {},
    });
    vi.spyOn(BuildConnection, 'open').mockResolvedValue(connection);
    const choice = await choose();
    assert(typeof choice !== 'string');
    const outcome = await offloadBuild({
      choice,
      expectedFingerprint: 'fingerprint',
      fingerprintInputs: async () => ({
        uncertain: 'the fingerprint environment has absolute paths outside the project: TOOL_CLI_PATH',
        remedy: 'Set cache.fingerprintEnv or cache.ignoreEnv in .stim.json (or ~/.stim/config.json).',
      }),
      request: {
        platform: 'ios',
        runtime: RUNTIME,
        configuration: null,
        scheme: null,
        iosProjectPath: 'ios',
        isExpo: false,
        optimizations: {},
      },
      stagingDir: join(root, 'staging'),
      onPhase: () => {},
      onEnter: () => {},
      onRecord: () => {},
      note: () => {},
    });
    expect(outcome).toMatchObject({
      ok: false,
      reason: 'the fingerprint environment has absolute paths outside the project: TOOL_CLI_PATH',
      remedy: 'Set cache.fingerprintEnv or cache.ignoreEnv in .stim.json (or ~/.stim/config.json).',
    });
  });

  it('an Android sync sends signing keys, tracked and gitignored', async () => {
    mkdirSync(join(root, 'android', 'app'), { recursive: true });
    const names = ['android/app/debug.keystore', 'android/app/release.keystore', 'android/keystore.properties'];
    for (const name of names) writeFileSync(join(root, name), 'bytes');
    writeFileSync(join(root, 'android', 'app', 'ignored.jks'), 'bytes');
    setExecutor({
      runFile: (_file, args) =>
        args?.includes('--git-common-dir') ? join(root, '.git') : args?.includes('ls-files') ? names.join('\0') : root,
    });
    const synced: string[] = [];
    const request = vi.fn<BuildConnection['request']>().mockImplementation(async (method, params) => {
      if (method === 'job.start') return { result: { job: 'job-1' } };
      if (method === 'build.offer') return { result: offer({ capacity: capacity({ loadPerCore: 1.5 }) }) };
      if (method === 'build.sync') {
        synced.push(...(params as { files: { path: string }[] }).files.map((file) => file.path));
        return { result: { missing: [] } };
      }
      return { error: { code: 'busy', message: 'stop here' } };
    });
    const connection = Object.assign(Object.create(BuildConnection.prototype), {
      host: [],
      request,
      close: vi.fn<() => void>(),
      onProgress: () => {},
    }) as BuildConnection;
    vi.spyOn(BuildConnection, 'open').mockResolvedValue(connection);
    const choice = await choose();
    assert(typeof choice !== 'string');
    await offloadBuild({
      choice,
      expectedFingerprint: 'fingerprint',
      request: {
        platform: 'android',
        isExpo: false,
        android: { variant: null, abi: null, gradleBuildCache: true, pch: 'auto', compilerCache: 'ccache' },
      },
      fingerprintInputs: async () => replayInputs([join(root, 'android', 'app', 'ignored.jks')]),
      stagingDir: join(root, 'staging'),
      onPhase: () => {},
      onEnter: () => {},
      onRecord: () => {},
      note: () => {},
    });
    expect(synced.toSorted()).toEqual([...names, 'android/app/ignored.jks'].toSorted());
  });

  it('an iOS sync sends an App Store Connect key and signing files the fingerprint reads', async () => {
    mkdirSync(join(root, 'apps', 'app', 'ios', 'fastlane'), { recursive: true });
    const names = ['apps/app/ios/App.xcodeproj/project.pbxproj', 'apps/app/ios/GoogleService-Info.plist'];
    mkdirSync(join(root, 'apps', 'app', 'ios', 'App.xcodeproj'), { recursive: true });
    const ignored = [
      'apps/app/ios/fastlane/AuthKey_ABC.p8',
      'apps/app/ios/dist.p12',
      'apps/app/ios/App.mobileprovision',
      'apps/app/ios/App.provisionprofile',
      'apps/app/ios/.env',
    ];
    for (const name of [...names, ...ignored]) writeFileSync(join(root, name), 'bytes');
    setExecutor({
      runFile: (_file, args) =>
        args?.includes('--git-common-dir') ? join(root, '.git') : args?.includes('ls-files') ? names.join('\0') : root,
    });
    const synced: string[] = [];
    const request = vi.fn<BuildConnection['request']>().mockImplementation(async (method, params) => {
      if (method === 'job.start') return { result: { job: 'job-1' } };
      if (method === 'build.offer') return { result: offer({ capacity: capacity({ loadPerCore: 1.5 }) }) };
      if (method === 'build.sync') {
        synced.push(...(params as { files: { path: string }[] }).files.map((file) => file.path));
        return { result: { missing: [] } };
      }
      return { error: { code: 'busy', message: 'stop here' } };
    });
    const connection = Object.assign(Object.create(BuildConnection.prototype), {
      host: [],
      request,
      close: vi.fn<() => void>(),
      onProgress: () => {},
    }) as BuildConnection;
    vi.spyOn(BuildConnection, 'open').mockResolvedValue(connection);
    const choice = await choose();
    assert(typeof choice !== 'string');
    await offloadBuild({
      choice,
      expectedFingerprint: 'fingerprint',
      request: {
        platform: 'ios',
        runtime: RUNTIME,
        configuration: null,
        scheme: null,
        iosProjectPath: 'apps/app/ios',
        isExpo: false,
        optimizations: {},
      },
      fingerprintInputs: async () => replayInputs(ignored.map((name) => join(root, name))),
      stagingDir: join(root, 'staging'),
      onPhase: () => {},
      onEnter: () => {},
      onRecord: () => {},
      note: () => {},
    });
    expect(synced.toSorted()).toEqual([...names, ...ignored].toSorted());
  });

  it('an Exact build asks for its pins in the offer and starts on the synced digest with the declared settings', async () => {
    const pins = { exact2: 'a'.repeat(40), bun: '1.4.2', rust: '1.97.0', checkout: 'exact2', url: null };
    const named = { id: 'exact', package: '@stim-cli/plugin-exact', version: '1.0.0', pins };
    const plugin = {
      ...named,
      payload: { env: { API_URL: 'x' } },
      checkout: { name: 'shop-app', sibling: '../../.exact/exact2/exact2' },
    };
    let started: unknown = null;
    const offered: unknown[] = [];
    const request = vi.fn<BuildConnection['request']>().mockImplementation(async (method, params) => {
      if (method === 'job.start') return { result: { job: 'job-1' } };
      if (method === 'build.offer') {
        offered.push(params);
        return { result: offer({ capacity: capacity({ loadPerCore: 1.5 }), plugin: { missing: [] } }) };
      }
      if (method === 'build.sync') return { result: { missing: [] } };
      started = params;
      return { error: { code: 'busy', message: 'stop here' } };
    });
    const connection: BuildConnection = Object.assign(Object.create(BuildConnection.prototype), {
      host: [],
      request,
      close: vi.fn<() => void>(),
      onProgress: () => {},
    });
    vi.spyOn(BuildConnection, 'open').mockResolvedValue(connection);
    const choice = await chooseBuildMachine({
      projectRoot: root,
      selected: 'mini',
      target: { ...IOS, runtime: null, plugin: named },
      here: IDLE,
      machines: credentials,
      note: () => {},
    });
    assert(typeof choice !== 'string');
    const outcome = await offloadBuild({
      choice,
      expectedFingerprint: null,
      request: {
        platform: 'ios',
        runtime: RUNTIME,
        configuration: null,
        scheme: null,
        isExpo: false,
        optimizations: null,
        plugin,
      },
      stagingDir: join(root, 'staging'),
      onPhase: () => {},
      onEnter: () => {},
      onRecord: () => {},
      note: () => {},
    });
    expect(outcome).toMatchObject({ ok: false, reason: 'start: busy: stop here' });
    expect(offered).toEqual([expect.objectContaining({ plugin: named })]);
    expect(started).toMatchObject({ platform: 'ios', plugin, fingerprint: expect.stringMatching(/^[0-9a-f]{64}$/) });
  });
});

test('excluded local builds require a remote regardless of relative load and refuse unsupported fallback', () => {
  const base = {
    selected: 'auto',
    machines: 1,
    here: IDLE,
    unsupported: null,
    localEnabled: false,
  };
  expect(offloadPlacement(base).offload).toBe(true);
  for (const override of [{ machines: 0 }, { unsupported: 'Release builds build here' }])
    expect(() => offloadPlacement({ ...base, ...override })).toThrow('local is disabled');
  expect(offloadPlacement({ ...base, selected: 'local' }).offload).toBe(false);
  expect(
    pickOffer({
      selected: 'auto',
      here: IDLE,
      localEnabled: false,
      target: IOS,
      offers: [{ machine: 'mini', offer: offer({ capacity: capacity({ loadPerCore: 1.9 }) }) }],
    }).order,
  ).toEqual([0]);
});

test("two operations resolve STIM_REMOTE_BUILD from their own environments, not the host's", async () => {
  const home = mkdtempSync(join(tmpdir(), 'stim-placement-'));
  vi.stubEnv('STIM_REMOTE_BUILD', 'auto');
  const operations = ['local', undefined].map((value) =>
    testContext({ home, env: { ...process.env, STIM_REMOTE_BUILD: value } }),
  );
  try {
    const selected = await Promise.all(
      operations.map((context) =>
        withAmbientContext(context, async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
          const placement = resolveBuildPlacement();
          return [placement.selected, buildPlacementSettings(placement.selected)[0]?.from];
        }),
      ),
    );
    expect(selected).toEqual([
      ['local', 'env'],
      ['auto', 'default'],
    ]);
  } finally {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
});

describe('missingPackageManagerRemedy', () => {
  it('names the package manager a worker could not start, not build approval', () => {
    const remedy = missingPackageManagerRemedy('linux-box', workerFailureReason('deps-failed', 'spawn pnpm ENOENT'));
    expect(remedy).toContain('linux-box has no pnpm');
    expect(remedy).toContain('corepack enable pnpm');
    expect(remedy).not.toMatch(/approv|doctor/i);
    expect(missingPackageManagerRemedy('linux-box', 'deps-failed: spawn yarn ENOENT')).toContain('no yarn');
  });
});

it('a worker prebuild failure points at its relayed output instead of build approval', () => {
  expect(prebuildFailedRemedy('build-mac', workerFailureReason('prebuild-failed', 'config plugin failed'))).toBe(
    '`stim logs --source build` shows the `expo prebuild` output from build-mac. Fix what it reports, then run the same command again, or rerun with --remote-build local.',
  );
  expect(prebuildFailedRemedy('build-mac', 'deps-failed: spawn pnpm ENOENT')).toBeUndefined();
});

it('a worker build failure or prebuild refusal gets its own remedy, and transport or fingerprint failures do not', () => {
  expect(
    workerBuildFailedRemedy('build-mac', workerFailureReason('exact-build-failed', 'production updater')),
  ).toContain('`stim logs --source build` shows from build-mac');
  expect(workerBuildFailedRemedy('build-mac', workerFailureReason('prebuild-refused', 'ios/ is tracked.'))).toBe(
    'Make the change the message from build-mac names, then run the same command again, or rerun with --remote-build local.',
  );
  expect(workerBuildFailedRemedy('build-mac', workerFailureReason('STIM_BUILD_FAILED', 'error'), false)).not.toContain(
    '--remote-build local',
  );
  for (const reason of [
    workerFailureReason('fingerprint-mismatch', 'the checkout there differs'),
    'the machine did not hand the build back (closed)',
  ])
    expect(workerBuildFailedRemedy('build-mac', reason)).toBeUndefined();
});
