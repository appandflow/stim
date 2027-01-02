import * as engineSwitch from '../daemon/engine-switch.ts';
import { takeLock } from '../engine-store/locks.ts';
import { withFingerprintOwnership } from '../engine/fingerprint-ownership.ts';
import { FINGERPRINT_SCHEMA } from '../fingerprint/key.ts';
import type { Fingerprint } from '../fingerprint/evaluate.ts';
import * as fingerprintEvaluator from '../fingerprint/evaluate.ts';
import { fingerprintForBuild } from '../fingerprint/operation.ts';
import { WorkspaceProcessCleanupError } from '../engine/workspace-process-lock.ts';
import * as desktopLinks from '../devices/stim-desktop.ts';
import { testContext } from './_context.ts';
import { CliExit } from '../cli-operation.ts';
import { recordBuild, recordedBuildKey } from '../engine/recorded-build.ts';
import { recordPrebuild } from '../engine/prebuild.ts';
import { createStim } from '../api.ts';
import * as iosOperation from '../commands/ios.ts';
import { operationState } from '../engine/operation-state.ts';
import { nativeIosFixture } from './_native-ios-project.ts';
import { writeNativeXcodeProject } from './_native-xcode-project.ts';
import { readWorkspaceLaunches } from '../stimd/metro/state.ts';
import { runReload } from '../commands/reload.ts';
import { createProjectRegistry } from '../integrations/project-registry.ts';
import { projectIntegrations } from '../integrations/projects.ts';
import { reactNativeIosProject } from '../integrations/react-native-ios.ts';
import { automaticDevicePlacement } from '../device-host/auto-placement.ts';
import type { HostedNativeTarget } from '../device-host/hosted-native.ts';
import { DeviceAdmissionRefusal, withDeviceBootAdmission } from '../engine/device-capacity.ts';
import { workspaceId } from '@stim-cli/core';
import { approvableSchemes } from '../engine/app-schemes.ts';
import { workerFailureReason } from '../build-placement.ts';
import { POD_MISSING_REASON } from '../engine/deps.ts';
import * as offloadClient from '../offload/client.ts';
import * as easBuild from '../engine/eas-build.ts';
import { BuildSlotCapacityError } from '../engine/build-slots.ts';
import * as planPlacement from '../device-host/plan-placement.ts';
import * as iosDevices from '../devices/ios.ts';
import * as tailnet from '../offload/tailnet.ts';
import * as sharedState from '@stim-cli/core/state';
import { requestNativeRunCancel } from '../engine/native-run.ts';
import { SETTING_SHAPE_REMEDY } from '../workspace/settings.ts';
import assert from 'node:assert';
import { vi } from 'vitest';
import * as crashDiagnostics from '../diagnostics/native-crash.ts';
import type { NdjsonRecord } from '../ndjson.ts';
import { captureProcessToken } from '../process-identity.ts';
import { ACTIVE_BUILD_KEY, buildReport, parseActiveBuild } from '../engine/build-progress.ts';
import { ClaimUnavailableError, readClaimSet } from '../ownership-claim.ts';
import { EventEmitter, once } from 'node:events';
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getProject, setDevice, upsertProject, writeConfigSetting } from '../workspace/config.ts';
import { prepareHostedIos } from '../device-host/hosted-ios.ts';
import { writeHostedNative } from '../workspace/placement-state.ts';
import type { HostedIosPlacement } from '@stim-cli/core/state';
import {
  buildMachinesFile,
  deviceHostMachinesFile,
  openLogDir,
  queryLogs,
  readBuildHistory,
  readBuildLedger,
  readLastBuilds,
} from '@stim-cli/core/state';
import { parseNdjsonText } from '../ndjson.ts';
import { IOS_DEV_MENU_OFF_DEFAULTS_PLIST } from '../engine/app-install.ts';
import { workspaceAgentDeviceDir, workspaceDir, workspaceLogsDir, workspaceStateFile } from '../workspace/paths.ts';
import type { WorkspaceState } from '../workspace/workspace-state.ts';
import { readWorkspaceState, writeWorkspaceState } from '../workspace/workspace-state.ts';
import {
  appNameFromPath,
  buildLogFile,
  cacheDescription,
  devClientScheme,
  iosConfigurationSetting,
  iosFacts,
  isReleaseConfiguration,
  lastBuildRecord,
  resolveConfiguration,
  resolveDeviceType,
  resolveRuntime,
  phaseLine,
  podAction,
  ensureWorkspaceStorageSafely,
  iosOp,
  runIosOperation,
  replaceCollector,
  pickDevClientScheme,
  schemesFromInfoPlist,
  writeLastBuild,
} from '../commands/ios.ts';
import { runCli } from '../cli/define-op.ts';
import { collectorProcessTitle, asProcessExit, makeError, makeExecutor, makeIosSim } from './_factories.ts';
import { ensureBooted, ensureOwnedDevice } from '../engine/device.ts';
import { ensureRemoteBootOwned } from '../engine/device-remote.ts';
import { IosDeviceMismatchError } from '../engine/device-ios.ts';
import { deviceModelRefusal, resolveIosWait, resolveSchemeSelection } from '../commands/ios/support.ts';
import { getExecutor, resetExecutor, setExecutor } from '../exec.ts';
import { recordCreatedDevice } from '../devices/created-devices.ts';
import type { IosSimSnapshot } from '../devices/ios.ts';
import {
  COMPILATION_CACHE_UNAVAILABLE,
  readBundleId,
  readBundleExecutable,
  type BuildIosResult,
} from '../engine/xcode.ts';
import { RELEASE_VERIFY_WAIT_MS, verifyLaunch } from '../engine/launch-verify.ts';
import { iosProcessRuntime } from '../commands/ios/launch.ts';
import {
  DEVICECTL_INSTALL_TIMEOUT_MS,
  LAUNCH_PROBE_TIMEOUT_MS,
  WIRELESS_INSTALL_TIMEOUT_MS,
  WIRELESS_LAUNCH_PROBE_TIMEOUT_MS,
} from '../engine/ios-device.ts';
import {
  recordRunStats,
  type recordCapacityRefusal as recordRefusal,
  type RecordStatsResult,
  type StatsRun,
} from '../engine/stats.ts';
import { buildCacheKey, entryDir, resolveBuild, storeBuild, workerScopedKey } from '../cache/build-cache.ts';
import { loadProjectProvider, resolveRemote } from '../engine/remote-cache.ts';
import { listLeaseFiles, takeLease } from '../engine/device-lease.ts';

const RUNTIMES = [
  {
    identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-26-5',
    name: 'iOS 26.5',
    version: '26.5',
    supportedDeviceTypes: [
      { identifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro', name: 'iPhone 17 Pro' },
      { identifier: 'com.apple.CoreSimulator.SimDeviceType.iPad-Pro-13-M4', name: 'iPad Pro 13-inch (M4)' },
    ],
  },
  {
    identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-18-5',
    name: 'iOS 18.5',
    version: '18.5',
    supportedDeviceTypes: [
      { identifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro', name: 'iPhone 17 Pro' },
    ],
  },
];
import { DEBUG_VERIFY_STEP_MS, type RunLease } from '../engine/device-lease-run.ts';

const writeHostedIos = (root: string, slot: string, host: HostedIosPlacement | null): void =>
  writeHostedNative(root, slot, host, 'ios');

const UDID = 'BF2A1C3D-4E5F-6071-8293-A4B5C6D7E8F9';
const FINGERPRINT = 'a3f9b1c2d3e4f5'.padEnd(64, '0');
const iosFingerprint = (hash: string, fields: Partial<Fingerprint> = {}): Fingerprint => ({
  schema: FINGERPRINT_SCHEMA,
  hash,
  platform: 'ios',
  native: 'tracked',
  inputs: [],
  nativePackages: [],
  configModules: [],
  config: null,
  portable: true,
  outsideLinks: [],
  opaque: [],
  from: 'evaluated',
  sourceSkips: 0,
  fingerprintConfigKeys: [],
  ...fields,
});
const DEVICE_PID = 4242;
const IDENTITY = { sha1: 'A'.repeat(40), name: 'Apple Development: Tester (TEAMID5678)' };
const PROFILE = {
  name: 'Stim Development',
  uuid: 'a-uuid',
  teamIdentifier: 'TEAMID5678',
  expirationDate: new Date('2099-01-01T00:00:00Z'),
  provisionedDevices: ['00008030-001A2B3C4D5E802E'],
  provisionsAllDevices: false,
  getTaskAllow: true,
  certificates: [],
};

type IosDeps = NonNullable<Parameters<typeof iosOp>[0]>;

type LooseDeps = {
  [K in keyof Required<IosDeps>]?: K extends 'buildIos'
    ? Required<IosDeps>[K]
    : Required<IosDeps>[K] extends (...args: infer A) => unknown
      ? (...args: A) => unknown
      : Required<IosDeps>[K];
};

type ReplaceCollectorArgs = Parameters<typeof replaceCollector>[0];

type CheckEasAuthArgs = Parameters<NonNullable<IosDeps['checkEasAuth']>>[0];
type CheckDeviceCapacityArgs = Parameters<NonNullable<IosDeps['checkDeviceCapacity']>>[0];
type AcquireBuildSlotArgs = Parameters<NonNullable<IosDeps['acquireBuildSlot']>>[0];

let tmpHome: string;
let root: string;

beforeEach(() => {
  const realExecutor = getExecutor();
  setExecutor(
    makeExecutor({
      runFile: (file, args, options) => (file === 'cp' ? realExecutor.runFile(file, args, options) : ''),
    }),
  );
  tmpHome = mkdtempSync(join(tmpdir(), 'stim-test-'));
  process.env.STIM_HOME = tmpHome;
  recordCreatedDevice('ios', UDID);
  root = realpathSync(mkdtempSync(join(tmpdir(), 'stim-ws-')));
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ name: 'fixture', dependencies: { 'react-native': '0.81.0' } }),
  );
});

afterEach(() => {
  rmSync(tmpHome, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
  delete process.env.STIM_HOME;
  delete process.env.STIM_TMPDIR;
  resetExecutor();
});

function captureAction(deps: LooseDeps) {
  const op = iosOp(deps as unknown as IosDeps);
  assert(op.run);
  const action = op.run;
  return (opts: Record<string, unknown> = {}) => action({ args: [], options: opts, parent: {}, version: '0.0.0' });
}

async function parseRemoteOption(args: string[]): Promise<unknown> {
  let parsed: Record<string, unknown> = {};
  await runCli({ ...iosOp(), run: ({ options }) => void (parsed = options) }, args, { version: '0.0.0' });
  return parsed.remote;
}

function parseFirst(lines: string[]) {
  const [first] = lines;
  assert(first);
  return JSON.parse(first);
}

interface RecordedArgs {
  [key: string]: unknown;
  installIosApp: { appPath?: unknown; proveInstalled?: unknown };
  launchIosApp: { devClientScheme?: unknown; metroPort?: unknown; bundleId?: unknown };
  buildIos: {
    configuration?: unknown;
    scheme?: unknown;
    root?: unknown;
    optimizations?: unknown;
    env?: NodeJS.ProcessEnv;
  };
  swapJsBundle: { cachedAppPath?: unknown; isExpo?: unknown; root?: unknown; env?: NodeJS.ProcessEnv };
  verifyReleaseLaunch: { pid?: unknown };
  readBundleId: unknown;
  readBundleExecutable: unknown;
  storeBuild: { options?: unknown; platform?: unknown; path?: unknown; key?: unknown };
  resolveBuild: { key?: unknown };
  evictBuild: { platform?: unknown; key?: unknown };
  verifyLaunch: { since?: unknown; logsDir?: unknown; platform?: unknown; deviceStreamId?: string | null };
  uploadRemote: { fingerprintHash?: unknown; buildPath?: unknown };
  resolveRemote: { projectRoot?: unknown; platform?: unknown; fingerprintHash?: unknown };
  replaceCollector: { udid?: unknown; bundleId?: unknown; appName?: unknown; appExecutable?: unknown };
  loadProjectProvider: { isExpo?: unknown; sources?: unknown; config?: unknown };
  acquireBuildLock: { root?: unknown; platform?: unknown; logFile?: unknown; key?: unknown };
  untrackedNativeFiles: { projectRoot?: unknown; iosProjectPath?: unknown };
  ensureWorkspaceStorage: unknown;
}

type IosBuildSuccess = Extract<BuildIosResult, { ok: true }>;
type IosBuildFailure = Extract<BuildIosResult, { ok: false }>;

function makeIosBuildSuccess(
  fields: Pick<IosBuildSuccess, 'appPath' | 'bundleId'> & Partial<Omit<IosBuildSuccess, 'ok'>>,
): IosBuildSuccess {
  return {
    ok: true,
    durationMs: 0,
    transcriptLines: 0,
    compilationCache: COMPILATION_CACHE_UNAVAILABLE,
    scheme: 'Fixture',
    project: { kind: 'project', flag: '-project', path: join(root, 'ios', 'Fixture.xcodeproj') },
    derivedDataPath: join(root, 'build'),
    productsDir: join(root, 'build', 'Build', 'Products', 'Debug-iphonesimulator'),
    ...fields,
  };
}

function makeIosBuildFailure(
  fields: Pick<IosBuildFailure, 'code'> & Partial<Omit<IosBuildFailure, 'ok'>>,
): IosBuildFailure {
  return {
    ok: false,
    durationMs: 0,
    transcriptLines: 0,
    compilationCache: COMPILATION_CACHE_UNAVAILABLE,
    diagnostics: [],
    truncated: 0,
    exitCode: null,
    tail: [],
    ...fields,
  };
}

function harness(overrides: LooseDeps = {}) {
  const calls: { order: string[]; args: RecordedArgs } = { order: [], args: {} as RecordedArgs };
  const record = (name: string, value: unknown) => {
    calls.order.push(name);
    calls.args[name] = value;
  };
  const appPath = join(root, 'build', 'Fixture.app');

  const deps: LooseDeps = {
    hostPlatform: () => 'darwin',
    ensureRemoteBootOwned: (args) => ensureRemoteBootOwned({ ...args, ledgerRoot: join(tmpHome, 'machine-eas') }),
    findProjectRoot: () => root,
    gitCommonDir: () => null,
    repoRoot: () => null,
    detectIsExpo: () => false,
    hostSimulatorArch: () => 'arm64',
    detectBundleId: () => 'com.example.app',
    devClientScheme: () => undefined,

    ensureOwnedDevice: async (args) => {
      record('ensureOwnedDevice', args);
      return { deviceUdid: UDID, deviceName: 'stim-fixture', owned: true };
    },
    listIosRuntimes: () => RUNTIMES,
    ensureBooted: async (args) => {
      record('ensureBooted', args);
      return { ok: true, udid: UDID };
    },
    resolveProjectMetro: async (port, path) => {
      record('resolveProjectMetro', { port, path });
      return { metro: { pid: 1, leader: 1, cwd: root } };
    },
    warmMetro: async (args) => {
      record('warmMetro', args);
    },
    fingerprint: async (path) => {
      record('fingerprint', path);
      return iosFingerprint(FINGERPRINT);
    },
    fingerprintForBuild: async (projectRoot, target, { operation, embedMode }) => {
      const compute = deps.fingerprint as NonNullable<IosDeps['fingerprint']>;
      const result = await compute(projectRoot, target, { env: operation?.env ?? process.env, embedMode, operation });
      return 'uncertain' in result ? result : { fingerprint: result, check: null };
    },
    untrackedNativeFiles: (args) => {
      record('untrackedNativeFiles', args);
      return [];
    },
    resolveBuild: (platform, key) => {
      record('resolveBuild', { platform, key });
      return null;
    },
    evictBuild: async (platform, key) => {
      record('evictBuild', { platform, key });
      return true;
    },
    storeBuild: (platform, key, path, options) => {
      record('storeBuild', {
        platform,
        key,
        path,
        options: typeof options === 'string' ? options : { overwrite: options?.overwrite, inputs: options?.inputs },
      });
      return path;
    },
    loadProjectProvider: async (projectRoot, opts) => {
      record('loadProjectProvider', { projectRoot, ...opts });
      return { none: true };
    },
    checkEasAuth: async (args) => {
      record('checkEasAuth', args);
      return { ok: true, account: 'janic' };
    },
    resolveRemote: async (args) => {
      record('resolveRemote', args);
      return null;
    },
    acquireBuildLock: (args) => {
      record('acquireBuildLock', args);
      return { acquired: true, path: join(tmpHome, 'build-locks', 'ios-k.lock'), lock: { pid: process.pid } };
    },
    releaseBuildLock: (handle) => {
      record('releaseBuildLock', handle);
      return true;
    },
    waitForBuild: async (args) => {
      record('waitForBuild', args);
      throw new Error('nothing should be waited for unless the lock was held');
    },
    uploadRemote: async (args) => {
      record('uploadRemote', args);
      return { uploaded: true };
    },
    planPrebuild: () => 'none',
    runPrebuild: async (...args) => {
      record('runPrebuild', args);
      return { ok: true, durationMs: 42000 };
    },
    readPodState: () => ({ hasPodfile: false, lockText: null, manifestText: null }),
    runPodInstall: async (...args) => {
      record('runPodInstall', args);
      return { ok: true, durationMs: 18000 };
    },
    iosToolchain: async () => ({
      stimBuild: 'fixture',
      compat: 2,
      arch: 'arm64',
      xcode: 'Xcode 27.1 / Build version 27A9275',
      simulatorSdk: '27.1',
      cocoapods: null,
    }),
    buildIos: async (args) => {
      record('buildIos', args);
      return makeIosBuildSuccess({ appPath, bundleId: 'com.example.app', durationMs: 161000, scheme: 'Fixture' });
    },
    readBundleId: (path) => {
      record('readBundleId', path);
      return 'com.example.app';
    },
    readBundleExecutable: (path) => {
      record('readBundleExecutable', path);
      return null;
    },
    installIosApp: (args) => {
      record('installIosApp', args);
      return { ok: true };
    },
    launchIosApp: (args) => {
      record('launchIosApp', args);
      return { ok: true, mode: 'launch' };
    },
    replaceCollector: async (args) => {
      record('replaceCollector', args);
      return { killed: null, streamId: 'stream-5150' };
    },
    checkPhysicalIosLog: async () => null,
    stopPreviousCollector: async (args) => {
      record('stopPreviousCollector', args);
      return { killed: null };
    },
    startDevServer: async (args) => {
      record('startDevServer', args);
      return {
        ok: false,
        error: { code: 'STIM_METRO_TIMEOUT', message: 'The dev server did not answer.', remedy: 'Run `stim logs`.' },
        lines: [],
      };
    },
    verifyLaunch: async (args) => {
      record('verifyLaunch', args);
      return { verified: true, waitedMs: 2500, record: { event: 'bundle_build_started' } };
    },
    swapJsBundle: async (args) => {
      record('swapJsBundle', args);
      return {
        ok: true,
        appPath: join(root, 'js-swap', 'Fixture.app'),
        tmpDir: join(root, 'js-swap'),
        hermes: true,
        durationMs: 1200,
      };
    },
    verifyReleaseLaunch: async (args) => {
      record('verifyReleaseLaunch', args);
      return { verified: true, waitedMs: 3000 };
    },
    followHostedLaunchLogs: () => ({
      readDeviceRecords: () => [],
      readNativeCrashes: () => [],
      deviceLogsThrough: () => null,
      processAlive: async () => null,
      stop: () => {},
    }),
    hostLanCandidates: () => [{ interfaceName: 'en0', address: '192.168.1.5' }],
    ensureLanReachable: async (args) => {
      record('ensureLanReachable', args);
      return { ok: true as const };
    },
    gateProfileForDevice: async (args) => {
      record('gateProfileForDevice', args);
      return { ok: true as const, profile: PROFILE };
    },
    sealAppForDevice: async (args) => {
      record('sealAppForDevice', args);
      return { ok: true as const, identity: IDENTITY, mode: 'preserve-metadata' as const };
    },
    installIosDeviceApp: (args) => {
      record('installIosDeviceApp', args);
      return { ok: true, appPath: args.appPath };
    },
    awaitIosDeviceLaunch: async (args) => {
      record('awaitIosDeviceLaunch', args);
      return { pid: DEVICE_PID };
    },
    iosDeviceProcess: (args) => {
      record('iosDeviceProcess', args);
      return { state: 'running', pid: DEVICE_PID };
    },
    verifyIosDeviceReleaseLaunch: async (args) => {
      record('verifyIosDeviceReleaseLaunch', args);
      return { verified: true, waitedMs: 3000, pid: DEVICE_PID };
    },
    ensureWorkspaceStorage: async (dir) => {
      record('ensureWorkspaceStorage', dir);
    },
    ...overrides,
  };
  deps.projectRegistry ??= createProjectRegistry(
    projectIntegrations.map((provider) =>
      provider.id !== 'react-native'
        ? provider
        : {
            ...provider,
            inspect(path) {
              const match = provider.inspect(path);
              return match
                ? {
                    ...match,
                    ios: async (settings) =>
                      reactNativeIosProject(
                        path,
                        settings,
                        deps as Partial<import('../commands/ios/dependencies.ts').IosDeps>,
                      ),
                  }
                : null;
            },
          },
    ),
  );
  return { deps, calls, appPath };
}

async function errorRecords() {
  const logDir = await openLogDir(workspaceLogsDir(root));
  try {
    return await logDir.query({ errorsOnly: true, sources: ['build'] });
  } finally {
    await logDir.close();
  }
}

async function run(opts: Record<string, unknown> = {}, overrides: LooseDeps = {}, onExit?: () => void) {
  const { deps, calls, appPath } = harness(overrides);
  const action = captureAction(deps);
  const logs: string[] = [];
  const errs: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  const origExit = process.exit;
  const previousExitCode = process.exitCode;
  process.exitCode = undefined;
  let exitCode: string | number | null | undefined = null;
  console.log = (l) => logs.push(String(l));
  console.error = (l) => errs.push(String(l));
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk, encodingOrCallback, callback) => {
    if (String(chunk) === '') {
      const flushed = typeof encodingOrCallback === 'function' ? encodingOrCallback : callback;
      flushed?.();
    } else logs.push(String(chunk).replace(/\n$/, ''));
    return true;
  });
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    errs.push(String(chunk).replace(/\n$/, ''));
    return true;
  });
  process.exit = asProcessExit((c) => {
    onExit?.();
    exitCode = c;
  });
  try {
    try {
      await action(opts);
    } catch (error) {
      if (!(error instanceof CliExit)) throw error;
      onExit?.();
      exitCode = error.exitCode;
    }
    exitCode ??= process.exitCode ?? null;
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
    console.log = origLog;
    console.error = origErr;
    process.exit = origExit;
    process.exitCode = previousExitCode;
  }
  return { logs, errs, exitCode, calls, appPath, stderr: errs.join('\n') };
}

function reserve(port = 8082) {
  upsertProject(root, { metroPort: port });
}

test('a queued fingerprint disagreement is warned once on stderr without changing JSON output', async () => {
  reserve();
  const directory = join(tmpHome, 'fingerprint');
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, 'disagreements.json'),
    JSON.stringify({
      count: 1,
      unreported: [{ platform: 'ios', recorded: 'a'.repeat(64), current: 'b'.repeat(64), changes: [] }],
    }),
  );
  vi.spyOn(fingerprintEvaluator, 'fingerprint').mockResolvedValue(iosFingerprint(FINGERPRINT));
  const first = await run({ json: true }, { fingerprintForBuild });
  const second = await run({ json: true }, { fingerprintForBuild });
  const warning = 'an earlier cache lookup used fingerprint';
  expect(first.stderr).toContain(warning);
  expect(first.logs.join('\n')).not.toContain(warning);
  expect(second.stderr).not.toContain(warning);
  expect(parseFirst(first.logs)).toBeDefined();
  expect(parseFirst(second.logs)).toBeDefined();
});

test('a patch newer than the install prevents storing a local iOS build', async () => {
  reserve();
  mkdirSync(join(root, 'node_modules'), { recursive: true });
  writeFileSync(join(root, 'node_modules', '.modules.yaml'), 'layoutVersion: 5\n');
  const old = new Date(Date.now() - 60_000);
  utimesSync(join(root, 'node_modules', '.modules.yaml'), old, old);
  mkdirSync(join(root, 'patches'), { recursive: true });
  writeFileSync(join(root, 'patches', 'fixture.patch'), 'fixture patch\n');
  const store = vi.fn<Required<IosDeps>['storeBuild']>();
  const result = await run({ json: true }, { storeBuild: store });
  expect(result.exitCode).toBeNull();
  expect(store).not.toHaveBeenCalled();
  expect(result.stderr).toContain('changed after the last install');
});

test.each([true, false])('a declared custom iOS patch newer=%s controls the local store', async (newer) => {
  reserve();
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  manifest.pnpm = { patchedDependencies: { 'fixture@1.0.0': 'vendor-patches/nested/fixture.patch' } };
  writeFileSync(join(root, 'package.json'), JSON.stringify(manifest));
  mkdirSync(join(root, 'vendor-patches', 'nested'), { recursive: true });
  writeFileSync(join(root, 'vendor-patches', 'nested', 'fixture.patch'), 'fixture patch\n');
  mkdirSync(join(root, 'node_modules'), { recursive: true });
  const stamp = join(root, 'node_modules', '.modules.yaml');
  writeFileSync(stamp, 'layoutVersion: 5\n');
  const time = new Date(Date.now() + (newer ? -60_000 : 60_000));
  utimesSync(stamp, time, time);
  const store = vi.fn<Required<IosDeps>['storeBuild']>((_platform, _key, path) => path);
  const result = await run({ json: true }, { storeBuild: store });
  expect(result.exitCode).toBeNull();
  expect(store).toHaveBeenCalledTimes(newer ? 0 : 1);
  expect(result.stderr.includes('changed after the last install')).toBe(newer);
});

function buildRecords() {
  const file = buildLogFile(root);
  return existsSync(file) ? parseNdjsonText(readFileSync(file, 'utf-8')) : [];
}

test.each([false, true])('the iOS API preserves retained Metro cleanup after cancellation=%s', async (cancel) => {
  const admission = vi.spyOn(await import('../daemon/client.ts'), 'beforeCommand').mockResolvedValue();
  reserve();
  const controller = new AbortController();
  const retainedClaimRoots = [join(tmpHome, 'retained-metro')];
  const original = iosOperation.runIosOperation;
  const adapter = vi
    .spyOn(iosOperation, 'runIosOperation')
    .mockImplementation((context, path, options, _deps, onFailure) => {
      const external: Partial<IosDeps> = {
        resolveProjectMetro: async () => ({ missing: true }),
        startDevServer: async () => {
          if (cancel) {
            operationState(context).cancelled = 'interrupted';
            controller.abort();
          }
          return {
            ok: false,
            error: {
              code: 'STIM_CLAIM_UNAVAILABLE',
              message: 'Metro cleanup is unresolved.',
              remedy: 'Recover Metro.',
            },
            retainedClaimRoots,
            lines: [],
          };
        },
      };
      const { deps } = harness(external);
      assert(deps.projectRegistry);
      return original(
        context,
        path,
        options,
        { ...external, projectRegistry: deps.projectRegistry, hostPlatform: () => 'darwin' },
        onFailure,
      );
    });
  try {
    await expect(
      createStim({ projectRoot: root, home: tmpHome, admission: 'none' }).run({
        platform: 'ios',
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({
      code: 'STIM_CLAIM_UNAVAILABLE',
      remedy: 'Recover Metro.',
      details: { cause: { retainedClaimRoots } },
    });
  } finally {
    adapter.mockRestore();
    admission.mockRestore();
  }
});

test('the API refuses recordedBuild and cleanAppState together with a physical device', async () => {
  const admission = vi.spyOn(await import('../daemon/client.ts'), 'beforeCommand').mockResolvedValue();
  const stim = createStim({ projectRoot: root, home: tmpHome, admission: 'none' });
  try {
    await expect(stim.run({ platform: 'ios', recordedBuild: true, device: true })).rejects.toMatchObject({
      code: 'STIM_BAD_ARG',
    });
    await expect(stim.run({ platform: 'android', cleanAppState: true, device: 'R5CT' })).rejects.toMatchObject({
      code: 'STIM_BAD_ARG',
    });
  } finally {
    admission.mockRestore();
  }
});

describe('the project gate', () => {
  test('a directory that depends on neither react-native nor expo is refused before any workspace state', async () => {
    reserve();
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'monorepo', devDependencies: { vitest: '5' } }));
    const { exitCode, logs, errs, calls } = await run({ json: true });
    expect(exitCode).toBe(1);
    const payload = parseFirst(logs);
    expect(payload.code).toBe('STIM_NO_PROJECT');
    expect(payload.message).toContain(join(root, 'package.json'));
    expect(payload.message).toMatch(/neither react-native nor expo/);
    expect(payload.remedy).toBeTruthy();
    expect(calls.order).toEqual([]);
    expect(errs.join('\n')).toContain(phaseLine('error', payload.message as string));
    expect(errs.join('\n')).toContain(phaseLine('failed', 'STIM_NO_PROJECT'));
  });

  test('a package.json that does not parse is refused as unreadable, not as a missing app dependency', async () => {
    reserve();
    writeFileSync(join(root, 'package.json'), '{ "name": "app", "dependencies": { "react-native": "0.81.0"');
    const { exitCode, logs, errs, calls } = await run({ json: true });
    expect(exitCode).toBe(1);
    const payload = parseFirst(logs);
    expect(payload.code).toBe('STIM_NO_PROJECT');
    expect(payload.message).toContain(join(root, 'package.json'));
    expect(payload.message).toMatch(/is not valid JSON/);
    expect(payload.message).not.toMatch(/neither react-native nor expo/);
    expect(payload.remedy).toMatch(/Fix the JSON/);
    expect(calls.order).toEqual([]);
    expect(errs.join('\n')).toContain(phaseLine('failed', 'STIM_NO_PROJECT'));
  });
});

const devServerStarted = (port = 8082, alreadyRunning = false) => ({
  ok: true as const,
  facts: { port, supervisorPid: 4242, mode: 'bare-inproc', logsDir: '/logs', alreadyRunning },
  waited: '(2.0s)',
});

describe('the Metro gate', () => {
  beforeEach(() => setExecutor(makeExecutor()));

  afterEach(() => vi.unstubAllEnvs());

  test.each(['25062', '80'])('pin %s bypasses the healthy old port and surfaces the start refusal', async (pin) => {
    reserve();
    vi.stubEnv('STIM_METRO_PORT', pin);
    const start = vi.fn<typeof import('../commands/start.ts').startDevServer>(async () => ({
      ok: false as const,
      error: { code: 'STIM_BAD_ARG', message: 'The old dev server is running.', remedy: 'Run `stim stop`.' },
      lines: [],
    }));
    const { exitCode, calls, logs } = await run({ json: true }, { startDevServer: start });
    expect(start).toHaveBeenCalledOnce();
    expect(exitCode).toBe(1);
    expect(parseFirst(logs).code).toBe('STIM_BAD_ARG');
    expect(calls.order).not.toContain('resolveProjectMetro');
    expect(calls.order).not.toContain('buildIos');
  });

  test('the same pin reuses a healthy recorded Metro', async () => {
    reserve();
    vi.stubEnv('STIM_METRO_PORT', '8082');
    const { exitCode, calls } = await run();
    expect(exitCode).toBe(null);
    expect(calls.order).not.toContain('startDevServer');
    expect(calls.args.launchIosApp.metroPort).toBe(8082);
  });

  test.each([true, false])(
    '--no-metro-check wires the pin without changing a reservation (recorded: %s)',
    async (recorded) => {
      if (recorded) reserve();
      vi.stubEnv('STIM_METRO_PORT', '25062');
      const { exitCode, calls } = await run({ metroCheck: false });
      expect(exitCode).toBe(null);
      expect(calls.args.launchIosApp.metroPort).toBe(25062);
      expect(calls.order).not.toContain('resolveProjectMetro');
      expect(calls.order).not.toContain('startDevServer');
      expect(getProject(root)?.metroPort).toBe(recorded ? 8082 : null);
    },
  );

  test('--no-metro-check refuses an invalid pin before building', async () => {
    reserve();
    vi.stubEnv('STIM_METRO_PORT', '80');
    const { exitCode, calls, logs } = await run({ json: true, metroCheck: false });
    expect(exitCode).toBe(1);
    expect(parseFirst(logs)).toMatchObject({ code: 'STIM_BAD_ARG', remedy: SETTING_SHAPE_REMEDY });
    expect(calls.order).not.toContain('buildIos');
  });

  test('a healthy dev server is used as is: no start and no devServer fact', async () => {
    reserve();
    const { exitCode, calls, logs } = await run({ json: true });
    expect(exitCode).toBe(null);
    expect(calls.order).not.toContain('startDevServer');
    expect(parseFirst(logs)).not.toHaveProperty('devServer');
  });

  test('a dead port starts the dev server through the start path, then builds against it', async () => {
    reserve();
    const starts: unknown[] = [];
    const { exitCode, calls, logs } = await run(
      { json: true },
      {
        resolveProjectMetro: async () => ({ missing: true }),
        startDevServer: async (args) => {
          starts.push(args);
          const interrupted = parseActiveBuild(readWorkspaceState(root)?.[ACTIVE_BUILD_KEY])?.phase;
          args.onReclaim?.('start');
          expect(parseActiveBuild(readWorkspaceState(root)?.[ACTIVE_BUILD_KEY])?.phase).toBe('cleanup');
          args.onReclaim?.('complete');
          expect(parseActiveBuild(readWorkspaceState(root)?.[ACTIVE_BUILD_KEY])?.phase).toBe(interrupted);
          return devServerStarted();
        },
      },
    );
    expect(exitCode).toBe(null);
    expect(starts).toEqual([expect.objectContaining({ root, remote: false })]);
    expect(calls.order.includes('buildIos')).toBeTruthy();
    expect(calls.args.launchIosApp.metroPort).toBe(8082);
    expect(parseFirst(logs).devServer).toEqual({ started: true, reason: 'not running' });
  });

  test('an idle-stopped dev server is started again and reported as such', async () => {
    reserve();
    writeWorkspaceState(root, { devServerStop: { reason: 'idle', at: '2026-09-25T00:00:00.000Z', idleMinutes: 60 } });
    const { exitCode, logs, errs } = await run(
      {},
      { resolveProjectMetro: async () => ({ missing: true }), startDevServer: async () => devServerStarted() },
    );
    expect(exitCode).toBe(null);
    expect(errs.join('\n')).toContain(phaseLine('metro', 'dev server stopped (idle); starting it'));
    expect(logs[0]).toContain(phaseLine('metro', 'running on port 8082 (started: stopped (idle))'));
  });

  test('the app is wired to the port the start reserved when a foreign process held the old one', async () => {
    reserve();
    const { exitCode, calls } = await run(
      {},
      {
        resolveProjectMetro: async () => ({ notOurs: 'pid 42 on port 8082 runs from /elsewhere', kind: 'foreign-cwd' }),
        startDevServer: async () => devServerStarted(8090),
      },
    );
    expect(exitCode).toBe(null);
    expect(calls.args.launchIosApp.metroPort).toBe(8090);
  });

  test('no reservation at all starts the dev server too', async () => {
    const { exitCode, calls } = await run({}, { startDevServer: async () => devServerStarted(8095) });
    expect(exitCode).toBe(null);
    expect(calls.order).not.toContain('resolveProjectMetro');
    expect(calls.args.launchIosApp.metroPort).toBe(8095);
  });

  test('a start that found the dev server already running is not reported as a start', async () => {
    reserve();
    const { exitCode, logs } = await run(
      { json: true },
      {
        resolveProjectMetro: async () => ({ missing: true }),
        startDevServer: async () => devServerStarted(8082, true),
      },
    );
    expect(exitCode).toBe(null);
    expect(parseFirst(logs)).not.toHaveProperty('devServer');
  });

  test('a failed start refuses with its cause before the device, boot, and fingerprint', async () => {
    reserve();
    const { errs, exitCode, calls, logs } = await run(
      { json: true },
      {
        resolveProjectMetro: async () => ({ missing: true }),
        startDevServer: async () => ({
          ok: false,
          error: { code: 'STIM_SUPERVISOR_EXITED', message: 'The supervisor exited (code 1).', remedy: 'Fix it.' },
          lines: ['metro: SyntaxError in metro.config.js'],
        }),
      },
    );
    expect(exitCode).toBe(1);
    expect(calls.order.includes('ensureOwnedDevice')).toBeFalsy();
    expect(calls.order.includes('fingerprint')).toBeFalsy();
    expect(parseFirst(logs)).toMatchObject({
      code: 'STIM_SUPERVISOR_EXITED',
      message: "Could not start this workspace's dev server: The supervisor exited (code 1).",
      remedy: 'Fix it.',
    });
    expect(errs.join('\n')).toContain('metro: SyntaxError in metro.config.js');
  });

  test.each([{ configuration: 'Release' }, { metroCheck: false }])(
    '%j neither probes nor starts the dev server',
    async (opts) => {
      reserve();
      const { exitCode, calls } = await run(opts, { resolveProjectMetro: async () => ({ missing: true }) });
      expect(exitCode).toBe(null);
      expect(calls.order).not.toContain('resolveProjectMetro');
      expect(calls.order).not.toContain('startDevServer');
    },
  );

  test('--no-metro-check proceeds without probing the port at all', async () => {
    reserve();
    const { exitCode, calls, logs } = await run({ metroCheck: false });
    expect(exitCode).toBe(null);
    expect(!calls.order.includes('resolveProjectMetro')).toBeTruthy();
    expect(calls.order.includes('buildIos')).toBeTruthy();
    expect(calls.args.launchIosApp.metroPort).toBe(8082);
    expect(logs[0]).toContain(phaseLine('metro', 'check skipped on port 8082'));
  });

  test('--no-metro-check with no reservation still wires the app to 8081', async () => {
    const { exitCode, calls } = await run({ metroCheck: false });
    expect(exitCode).toBe(null);
    expect(calls.args.launchIosApp.metroPort).toBe(8081);
  });

  test('--no-metro-check does not poll for a bundle it was told not to expect -- and does not claim one', async () => {
    reserve();
    const { logs, calls, errs } = await run({ json: true, metroCheck: false });
    expect(!calls.order.includes('verifyLaunch')).toBeTruthy();
    expect(parseFirst(logs).launched).toBe('unverified');
    expect(errs.join('\n')).toMatch(/skipped \(--no-metro-check\)/);
  });
});

function tick() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('the simulator boot gate', () => {
  beforeEach(() => setExecutor(makeExecutor()));

  test('the fingerprint starts with the boot, and each line reports its own wall time', async () => {
    reserve();
    let clock = 1_000_000;
    const events: string[] = [];
    let bootStartedAt = 0;
    let fingerprintStartedAt = 0;
    let markFingerprintStarted: () => void = () => {};
    const fingerprintStarted = new Promise<void>((resolve) => {
      markFingerprintStarted = resolve;
    });
    const pending = run(
      {},
      {
        now: () => clock,
        ensureOwnedDevice: async () => ({
          deviceUdid: UDID,
          deviceName: 'stim-fixture',
          owned: true,
          created: true,
        }),
        ensureBooted: async () => {
          bootStartedAt = clock;
          events.push('boot start');
          await tick();
          await tick();
          clock += 30_000;
          events.push('boot end');
          return { ok: true, udid: UDID };
        },
        fingerprint: async () => {
          fingerprintStartedAt ||= clock;
          events.push('fingerprint start');
          markFingerprintStarted();
          await tick();
          clock += 3_000;
          events.push('fingerprint end');
          return iosFingerprint(FINGERPRINT);
        },
      },
    );
    await fingerprintStarted;
    await vi.runAllTimersAsync();
    const { exitCode, errs } = await pending;
    expect(exitCode).toBe(null);
    expect(events.slice(0, 3)).toEqual(['boot start', 'fingerprint start', 'fingerprint end']);
    expect(events).toContain('boot end');
    expect(bootStartedAt).toBe(fingerprintStartedAt);
    const out = errs.join('\n');
    expect(out).toMatch(/fingerprint a3f9b1\.\. miss \(3s\)/);
    expect(out).toMatch(/booted \(33s\)/);
  });

  test('a created sim that fails to boot refuses before the install, not after it', async () => {
    reserve();
    const { exitCode, errs, calls } = await run(
      {},
      {
        ensureOwnedDevice: async () => ({
          deviceUdid: UDID,
          deviceName: 'stim-fixture',
          owned: true,
          created: true,
        }),
        ensureBooted: async () => ({
          failed: true,
          reason: 'Could not boot simulator BF2A: CoreLocationMigrator failed',
        }),
      },
    );
    expect(exitCode).toBe(1);
    expect(calls.order.includes('installIosApp')).toBe(false);
    expect(calls.order.includes('launchIosApp')).toBe(false);
    const out = errs.join('\n');
    expect(out).toMatch(/STIM_NO_DEVICE/);
    expect(out).toMatch(/CoreLocationMigrator failed/);
  });

  test('an uncertain fingerprint builds and installs without caching, and prints the evaluator stderr', async () => {
    reserve();
    const { exitCode, calls, errs } = await run(
      {},
      { fingerprint: async () => ({ uncertain: 'fixture', stderrTail: ['FUZZ_REQUIRED_KEY is not set'] }) },
    );
    expect(exitCode).toBe(null);
    expect(errs.join('\n')).toMatch(/unavailable: fixture\n.*FUZZ_REQUIRED_KEY is not set/);
    expect(calls.order).toContain('buildIos');
    expect(calls.order).toContain('installIosApp');
    expect(calls.order).not.toContain('storeBuild');
  });
});

describe('parked simulator adoption', () => {
  beforeEach(() => setExecutor(makeExecutor()));

  test('sweeps old apps before install, uses the parked cache key, and reports adopted', async () => {
    reserve();
    const events: string[] = [];
    let installArgs: Record<string, unknown> = {};
    const { exitCode, errs } = await run(
      { metroCheck: false },
      {
        ensureOwnedDevice: async () => ({
          deviceUdid: UDID,
          deviceName: 'stim-fixture (iPhone 17 Pro 26.5)',
          owned: true,
          adopted: true,
          adoptionPending: true,
          parkedCacheKey: `${FINGERPRINT}-debug-sim-arm64`,
        }),
        clearOtherUserApps: () => {
          events.push('sweep');
          return { listed: true, kept: true, removed: ['com.example.old'], failed: [] };
        },
        clearIosAppData: () => {
          events.push('data');
        },
        clearIosAdoptionPending: () => events.push('clear'),
        installIosApp: (args) => {
          events.push('install');
          installArgs = args;
          return { ok: true, skipped: true };
        },
      },
    );
    expect(exitCode).toBe(null);
    expect(events).toEqual(['sweep', 'data', 'install', 'clear']);
    expect(installArgs.proveInstalled).toBe(true);
    expect(errs.join('\n')).toMatch(/device\s+stim-fixture .* adopted/);
    expect(errs.join('\n')).toMatch(/removed com\.example\.old/);
    expect(errs.join('\n')).toMatch(/cleared \S+ data left by the previous workspace/);
  });

  test.each([
    ['an expo-dev-client app', 'fixture', IOS_DEV_MENU_OFF_DEFAULTS_PLIST],
    ['a bare app', undefined, null],
  ])('adopting %s clears its data into the dev-menu-off defaults it needs', async (_label, scheme, plist) => {
    reserve();
    let options: unknown;
    const { exitCode } = await run(
      { metroCheck: false },
      {
        devClientScheme: () => scheme,
        ensureOwnedDevice: async () => ({
          deviceUdid: UDID,
          deviceName: 'stim-fixture (iPhone 17 Pro 26.5)',
          owned: true,
          adopted: true,
          adoptionPending: true,
        }),
        clearOtherUserApps: () => ({ listed: true, kept: true, removed: [], failed: [] }),
        clearIosAppData: (_udid, _bundleId, opts) => {
          options = opts;
        },
        clearIosAdoptionPending: () => {},
        installIosApp: () => ({ ok: true, skipped: true }),
      },
    );
    expect(exitCode).toBe(null);
    expect(options).toEqual({ defaultsPlist: plist });
  });

  test.each([
    ['no parked cache key', undefined, true],
    ['a different parked cache key', 'different-build', false],
  ])('adoption with %s proves the installed bytes: %s', async (_label, parkedCacheKey, proves) => {
    reserve();
    let proveInstalled: unknown;
    const { exitCode } = await run(
      { metroCheck: false },
      {
        ensureOwnedDevice: async () => ({
          deviceUdid: UDID,
          deviceName: 'stim-fixture (iPhone 17 Pro 26.5)',
          owned: true,
          adopted: true,
          adoptionPending: true,
          ...(parkedCacheKey ? { parkedCacheKey } : {}),
        }),
        clearOtherUserApps: () => ({ listed: true, kept: false, removed: [], failed: [] }),
        clearIosAdoptionPending: () => {},
        installIosApp: (args) => {
          proveInstalled = args.proveInstalled;
          return { ok: true };
        },
      },
    );
    expect(exitCode).toBe(null);
    expect(proveInstalled).toBe(proves);
  });

  test('a failed dev-client preparation after the data clear leaves adoption pending', async () => {
    reserve();
    let cleared = false;
    const { exitCode } = await run(
      { metroCheck: false },
      {
        ensureOwnedDevice: async () => ({
          deviceUdid: UDID,
          deviceName: 'stim-fixture (iPhone 17 Pro 26.5)',
          owned: true,
          adopted: true,
          adoptionPending: true,
        }),
        clearOtherUserApps: () => ({ listed: true, kept: true, removed: [], failed: [] }),
        clearIosAppData: () => {},
        clearIosAdoptionPending: () => {
          cleared = true;
        },
        installIosApp: () => ({
          failed: true,
          code: 'STIM_INSTALL_FAILED',
          reason: 'could not prepare the dev client',
        }),
      },
    );
    expect(exitCode).toBe(1);
    expect(cleared).toBe(false);
  });

  test('a failed data clear refuses before install and leaves adoption pending', async () => {
    reserve();
    let cleared = false;
    let installed = false;
    const { exitCode, errs } = await run(
      { metroCheck: false },
      {
        ensureOwnedDevice: async () => ({
          deviceUdid: UDID,
          deviceName: 'stim-fixture (iPhone 17 Pro 26.5)',
          owned: true,
          adopted: true,
          adoptionPending: true,
        }),
        clearOtherUserApps: () => ({ listed: true, kept: true, removed: [], failed: [] }),
        clearIosAppData: () => {
          throw new Error('container busy');
        },
        clearIosAdoptionPending: () => {
          cleared = true;
        },
        installIosApp: () => {
          installed = true;
          return { ok: true };
        },
      },
    );
    expect(exitCode).toBe(1);
    expect(cleared).toBe(false);
    expect(installed).toBe(false);
    expect(errs.join('\n')).toMatch(/Could not clear the data .*container busy.*did not install or launch/s);
  });

  test('a failed app listing refuses before install and leaves adoption pending', async () => {
    reserve();
    let cleared = false;
    let proveInstalled: unknown;
    const { exitCode, errs } = await run(
      { metroCheck: false },
      {
        ensureOwnedDevice: async () => ({
          deviceUdid: UDID,
          deviceName: 'stim-fixture (iPhone 17 Pro 26.5)',
          owned: true,
          adopted: true,
          adoptionPending: true,
          parkedCacheKey: 'different-build',
        }),
        clearOtherUserApps: () => ({ listed: false, kept: false, removed: [], failed: [] }),
        clearIosAdoptionPending: () => {
          cleared = true;
        },
        installIosApp: (args) => {
          proveInstalled = args.proveInstalled;
          return { ok: true };
        },
      },
    );
    expect(exitCode).toBe(1);
    expect(cleared).toBe(false);
    expect(errs.join('\n')).toMatch(/Could not list apps .* did not install or launch/);
    expect(proveInstalled).toBe(undefined);
  });

  test('a failed old-app uninstall refuses before install and leaves adoption pending', async () => {
    reserve();
    let cleared = false;
    let installed = false;
    const { exitCode, errs } = await run(
      { metroCheck: false },
      {
        ensureOwnedDevice: async () => ({
          deviceUdid: UDID,
          deviceName: 'stim-fixture (iPhone 17 Pro 26.5)',
          owned: true,
          adopted: true,
          adoptionPending: true,
        }),
        clearOtherUserApps: () => ({ listed: true, kept: false, removed: [], failed: ['com.example.old'] }),
        clearIosAdoptionPending: () => {
          cleared = true;
        },
        installIosApp: () => {
          installed = true;
          return { ok: true };
        },
      },
    );
    expect(exitCode).toBe(1);
    expect(cleared).toBe(false);
    expect(installed).toBe(false);
    expect(errs.join('\n')).toMatch(/Could not remove com\.example\.old.*did not install or launch/);
  });
});

describe('clean app state', () => {
  beforeEach(() => setExecutor(makeExecutor()));

  test.each([
    ['cleans and resets the keychain before a skipped install', true, ['sweep', 'data', 'keychain', 'install']],
    ['leaves a plain run on its own simulator untouched', false, ['install']],
  ])('cleanAppState %s', async (_label, cleanAppState, expected) => {
    reserve();
    const events: string[] = [];
    let proveInstalled: unknown;
    const { exitCode, errs } = await run(
      { metroCheck: false, cleanAppState },
      {
        clearOtherUserApps: () => {
          events.push('sweep');
          return { listed: true, kept: true, removed: ['com.example.other'], failed: [] };
        },
        clearIosAppData: () => {
          events.push('data');
        },
        resetIosKeychain: () => {
          events.push('keychain');
        },
        clearIosAdoptionPending: () => events.push('adoption'),
        installIosApp: (args) => {
          events.push('install');
          proveInstalled = args.proveInstalled;
          return { ok: true, skipped: true };
        },
      },
    );
    expect(exitCode).toBe(null);
    expect(events).toEqual(expected);
    expect(proveInstalled).toBe(true);
    expect(/removed com\.example\.other, left by an earlier run/.test(errs.join('\n'))).toBe(cleanAppState);
  });

  test('refuses to clean a simulator Stim does not own', async () => {
    reserve();
    let swept = false;
    const { exitCode, errs } = await run(
      { metroCheck: false, cleanAppState: true },
      {
        ensureOwnedDevice: async () => ({ deviceUdid: UDID, deviceName: 'My iPhone', owned: false }),
        clearOtherUserApps: () => {
          swept = true;
          return { listed: true, kept: false, removed: [], failed: [] };
        },
      },
    );
    expect(exitCode).toBe(1);
    expect(swept).toBe(false);
    expect(errs.join('\n')).toMatch(/cleanAppState clears only a simulator Stim owns/);
  });

  test('a failed keychain reset refuses before install without mentioning adoption', async () => {
    reserve();
    let installed = false;
    const { exitCode, errs } = await run(
      { metroCheck: false, cleanAppState: true },
      {
        clearOtherUserApps: () => ({ listed: true, kept: false, removed: [], failed: [] }),
        resetIosKeychain: () => {
          throw new Error('keychain busy');
        },
        installIosApp: () => {
          installed = true;
          return { ok: true };
        },
      },
    );
    expect(exitCode).toBe(1);
    expect(installed).toBe(false);
    expect(errs.join('\n')).toMatch(/Could not reset the keychain .*keychain busy.* Stim did not install or launch/s);
    expect(errs.join('\n')).not.toMatch(/adoption cleanup pending/);
  });
});

function simctlClock(step: number) {
  const state = { now: 1_000_000 };
  setExecutor(
    makeExecutor({
      runFile: (file, args = []) => {
        const cmd = [file, ...args].join(' ');
        if (cmd.includes('launchctl list')) return '4242\t0\tcom.apple.SpringBoard\n';
        if (!cmd.includes('simctl list devices')) return '';
        state.now += step;
        return JSON.stringify({
          devices: {
            'com.apple.CoreSimulator.SimRuntime.iOS-26-5': [
              {
                udid: UDID,
                name: 'stim-fixture',
                state: 'Booted',
                isAvailable: true,
                deviceTypeIdentifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-17',
              },
            ],
          },
        });
      },
    }),
  );
  return state;
}

describe('the boot this run performed', () => {
  test('is trusted: the booted line does not pay for another simulator list', async () => {
    reserve();
    const clock = simctlClock(8000);
    const { errs, exitCode } = await run(
      {},
      {
        now: () => clock.now,
        ensureBooted,
        ensureOwnedDevice: async () => ({
          deviceUdid: UDID,
          deviceName: 'stim-fixture',
          owned: true,
          created: true,
          booting: { udid: UDID, done: Promise.resolve() },
        }),
      },
    );
    expect(exitCode).toBe(null);
    const line = errs.find((l) => /booted \(/.test(l));
    assert(line);
    expect(Number(/booted \((\d+)ms\)/.exec(line)?.[1])).toBeLessThan(100);
  });

  test('a sim this run did not boot is still listed, and the line says what that cost', async () => {
    reserve();
    const clock = simctlClock(8000);
    const { errs, exitCode } = await run(
      {},
      {
        now: () => clock.now,
        ensureBooted,
        ensureOwnedDevice: async () => ({ deviceUdid: UDID, deviceName: 'stim-fixture', owned: true }),
      },
    );
    expect(exitCode).toBe(null);
    expect(errs.join('\n')).toMatch(/booted \(8s\)/);
  });
});

describe('Metro prefetch', () => {
  beforeEach(() => setExecutor(makeExecutor()));

  test.each([null, '/custom.bundle?platform=ios&dev=true'])(
    'starts before native work without waiting for the bundle: %s',
    async (bundleUrl) => {
      reserve();
      let warming = false;
      const { exitCode, calls } = await run(
        {},
        {
          resolveSettings: () =>
            bundleUrl ? { metro: { warmupUrl: { ios: bundleUrl, android: '/other.bundle?platform=android' } } } : {},
          warmMetro: (args) => {
            expect(args).toMatchObject({
              port: 8082,
              platform: 'ios',
              isExpo: false,
              appId: 'com.example.app',
              bundleUrl,
              logsDir: expect.stringMatching(/logs$/),
              root: expect.any(String),
            });
            warming = true;
            return new Promise(() => {});
          },
          fingerprint: async () => {
            expect(warming).toBe(true);
            return iosFingerprint(FINGERPRINT);
          },
        },
      );
      expect(exitCode).toBe(null);
      expect(calls.args.verifyLaunch).toMatchObject({ requireBundleResponse: true });
    },
  );

  test('disabling warmup still verifies Metro and completes the native run', async () => {
    reserve();
    const warmMetro = vi.fn<() => Promise<void>>(async () => {});
    const { exitCode, calls } = await run(
      {},
      {
        warmMetro,
        resolveSettings: () => ({ optimizations: { metroWarmup: false } }),
      },
    );
    expect(exitCode).toBe(null);
    expect(warmMetro).not.toHaveBeenCalled();
    expect(calls.order).toContain('resolveProjectMetro');
    expect(calls.order).toContain('verifyLaunch');
  });

  test.each([{ configuration: 'Release' }, { metroCheck: false }])('skips prefetch for %j', async (opts) => {
    reserve();
    const warmMetro = vi.fn<() => Promise<void>>(async () => {});
    await run(opts, { warmMetro });
    expect(warmMetro).not.toHaveBeenCalled();
  });

  test('does not prefetch a dev server that could not be started', async () => {
    reserve();
    const warmMetro = vi.fn<() => Promise<void>>(async () => {});
    await run({}, { warmMetro, resolveProjectMetro: async () => ({ missing: true }) });
    expect(warmMetro).not.toHaveBeenCalled();
  });
});

describe('the device preparation step', () => {
  beforeEach(() => setExecutor(makeExecutor()));

  test('a boot admission refused before the simulator is created keeps its code and remedy', async () => {
    reserve();
    const refused = await run(
      { json: true },
      {
        ensureOwnedDevice: async () => {
          throw new DeviceAdmissionRefusal({
            code: 'STIM_AT_CAPACITY',
            message: 'This run would wait for a boot slot (2/2 boots in flight) held by a, b; queue position 1 of 1.',
            remedy:
              'Stop an environment (stim stop), retry with a longer --wait <seconds>, or raise concurrency.maxDevices.',
          });
        },
      },
    );
    expect(refused.exitCode).toBe(1);
    const payload = parseFirst(refused.logs);
    expect(payload.code).toBe('STIM_AT_CAPACITY');
    expect(payload.remedy).toMatch(/--wait <seconds>/);
  });

  describe('a simulator still waiting in the boot queue', () => {
    const RUNTIME_ID = 'com.apple.CoreSimulator.SimRuntime.iOS-27-0';

    function pendingCreation() {
      let resolve!: (device: Record<string, unknown>) => void;
      let reject!: (error: unknown) => void;
      const created = new Promise<Record<string, unknown>>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return {
        resolve: () => resolve({ deviceUdid: UDID, deviceName: 'stim-fixture', owned: true, created: true }),
        reject,
        device: async () => ({ owned: true, creating: { runtimeId: RUNTIME_ID, created } }),
      };
    }

    test('builds for any simulator before it exists, then boots, installs and launches on the created one', async () => {
      reserve();
      const creation = pendingCreation();
      let markBuilding!: () => void;
      const building = new Promise<void>((resolve) => {
        markBuilding = resolve;
      });
      const seen: { order: string[] } = { order: [] };
      const pending = run(
        {},
        {
          ensureOwnedDevice: creation.device,
          buildIos: async (args) => {
            seen.order = [...seen.order, 'buildIos'];
            buildArgs = args;
            markBuilding();
            return makeIosBuildSuccess({
              appPath: join(root, 'build', 'Fixture.app'),
              bundleId: 'com.example.app',
              durationMs: 1000,
              scheme: 'Fixture',
            });
          },
          ensureBooted: async (args) => {
            seen.order = [...seen.order, 'ensureBooted'];
            bootedDevice = args;
            return { ok: true, udid: UDID };
          },
        },
      );
      let buildArgs: Record<string, unknown> | undefined;
      let bootedDevice: unknown;
      await building;
      await vi.advanceTimersByTimeAsync(0);
      expect(seen.order).toEqual(['buildIos']);
      expect(buildArgs).toMatchObject({ udid: null, destination: 'generic/platform=iOS Simulator', arch: 'arm64' });
      creation.resolve();
      await vi.runAllTimersAsync();
      const { exitCode, calls } = await pending;
      expect(exitCode).toBe(null);
      expect(seen.order).toEqual(['buildIos', 'ensureBooted']);
      expect(bootedDevice).toMatchObject({ device: { deviceUdid: UDID, created: true } });
      expect(calls.args['installIosApp']).toMatchObject({ udid: UDID });
      expect(calls.args['launchIosApp']).toMatchObject({ udid: UDID });
    });

    test('stores the build under the key a run with an existing simulator uses, and keeps that run on its udid', async () => {
      reserve();
      const existing = await run({});
      const creation = pendingCreation();
      creation.resolve();
      const waiting = await run({}, { ensureOwnedDevice: creation.device });
      expect(existing.calls.args['buildIos']).toMatchObject({ udid: UDID, destination: null, arch: null });
      expect(waiting.calls.args['storeBuild']).toEqual(existing.calls.args['storeBuild']);
    });

    test('a build that fails while the simulator is still queued abandons the queue and creates nothing', async () => {
      reserve();
      let slotSignal: AbortSignal | undefined;
      const { exitCode, calls } = await run(
        {},
        {
          ensureOwnedDevice: async (args) => {
            const policy = args.flags?.deviceSlotWait;
            slotSignal = policy?.signal;
            policy?.waitingFor?.({
              kind: 'device-slot',
              inUse: 1,
              max: 1,
              since: new Date().toISOString(),
              position: 1,
              resource: 'booted devices',
            });
            const created = new Promise<never>((_resolve, reject) => {
              policy?.signal?.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
            });
            return { owned: true, creating: { runtimeId: RUNTIME_ID, created } };
          },
          buildIos: async () => makeIosBuildFailure({ code: 'STIM_BUILD_FAILED' }),
        },
      );
      expect(exitCode).toBe(1);
      expect(slotSignal?.aborted).toBe(true);
      expect(calls.order).not.toContain('ensureBooted');
    });

    test('a build that fails after the simulator was admitted waits for its creation and ledger entry before the run exits', async () => {
      reserve();
      let ledgerWritten = false;
      let writeLedger!: () => void;
      let markBuilt!: () => void;
      const built = new Promise<void>((resolve) => {
        markBuilt = resolve;
      });
      let ledgerAtExit: boolean | undefined;
      const pending = run(
        {},
        {
          ensureOwnedDevice: async () => ({
            owned: true,
            creating: {
              runtimeId: RUNTIME_ID,
              created: new Promise((resolve) => {
                writeLedger = () => {
                  ledgerWritten = true;
                  resolve({ deviceUdid: UDID, deviceName: 'stim-fixture', owned: true, created: true });
                };
              }),
            },
          }),
          buildIos: async () => {
            markBuilt();
            return makeIosBuildFailure({ code: 'STIM_BUILD_FAILED' });
          },
        },
        () => {
          ledgerAtExit = ledgerWritten;
        },
      );
      await built;
      await vi.advanceTimersByTimeAsync(1000);
      expect(ledgerAtExit).toBeUndefined();
      writeLedger();
      const { exitCode } = await pending;
      expect(exitCode).toBe(1);
      expect(ledgerAtExit).toBe(true);
    });

    test('a creation that fails during the build refuses with its code after the build, before any boot or install', async () => {
      reserve();
      const creation = pendingCreation();
      let markBuilding!: () => void;
      const building = new Promise<void>((resolve) => {
        markBuilding = resolve;
      });
      const pending = run(
        { json: true },
        {
          ensureOwnedDevice: creation.device,
          buildIos: async () => {
            markBuilding();
            return makeIosBuildSuccess({
              appPath: join(root, 'build', 'Fixture.app'),
              bundleId: 'com.example.app',
              durationMs: 1000,
              scheme: 'Fixture',
            });
          },
        },
      );
      await building;
      creation.reject(
        new DeviceAdmissionRefusal({
          code: 'STIM_AT_CAPACITY',
          message: 'Waited 1m00s for a boot slot (2/2 boots in flight).',
          remedy: 'Stop an environment (stim stop), retry with a longer --wait <seconds>.',
        }),
      );
      await vi.runAllTimersAsync();
      const { exitCode, logs, calls } = await pending;
      expect(exitCode).toBe(1);
      expect(parseFirst(logs).code).toBe('STIM_AT_CAPACITY');
      expect(calls.order).not.toContain('ensureBooted');
      expect(calls.order).not.toContain('installIosApp');
    });
  });

  test('a model or runtime mismatch refusal carries its own remedy, not the toolchain one', async () => {
    reserve();
    const mismatch = await run(
      { json: true },
      {
        ensureOwnedDevice: async () => {
          throw new IosDeviceMismatchError(
            "this project's sim runs iOS 26.2, but --runtime asked for 18.6. Stim will not silently boot a different iOS version.",
          );
        },
      },
    );
    expect(mismatch.exitCode).toBe(1);
    const payload = parseFirst(mismatch.logs);
    expect(payload.code).toBe('STIM_NO_DEVICE');
    expect(payload.message).toMatch(/--runtime asked for 18\.6/);
    expect(payload.remedy).toMatch(/--slot <name>/);
    expect(payload.remedy).not.toMatch(/stim doctor/);

    const toolchain = await run(
      { json: true },
      {
        ensureOwnedDevice: async () => {
          throw new Error('simctl list failed');
        },
      },
    );
    expect(parseFirst(toolchain.logs).remedy).toMatch(/stim doctor/);
  });
});

describe('launch verification', () => {
  test('a verified launch reports launched: true and polls this workspace timeline', async () => {
    reserve();
    const { logs, exitCode, calls } = await run({ json: true });
    expect(exitCode).toBe(null);
    expect(parseFirst(logs).launched).toBe(true);
    expect(calls.args.verifyLaunch.logsDir).toBe(workspaceLogsDir(root));
    expect(Number.isFinite(calls.args.verifyLaunch.since)).toBeTruthy();
    expect(calls.args.verifyLaunch.platform).toBe('ios');
  });

  test('an app error with a live native process recommends reload instead of another native run', async () => {
    reserve();
    const { errs, logs } = await run(
      {},
      {
        verifyLaunch: async () => ({
          verified: true,
          processAlive: true,
          errors: [{ src: 'metro', msg: 'ERROR [Error: root render failed]' }],
        }),
      },
    );
    const text = errs.join('\n');
    expect(text).toMatch(/native app is still running/);
    expect(text).toContain('stim reload ios');
    expect(text).toMatch(/Do not run `stim ios` unless native inputs changed or the app process exits/);
    expect(logs[0]).toMatch(/^WARNING: .*app errors detected/);
    expect(logs.join('\n')).not.toContain('OK:');
  });

  test('a verified launch counts the device log instead of printing it', async () => {
    reserve();
    const { errs } = await run(
      {},
      {
        verifyLaunch: async () => ({
          verified: true,
          waitedMs: 2500,
          errors: [
            { src: 'device', proc: 'Fixture', msg: 'Failed to send CA Event for app launch measurements' },
            { src: 'device', proc: 'Fixture', msg: 'NSBundle (null) initWithPath failed' },
            {
              src: 'client',
              msg: 'a redbox from the app',
              stack: Array.from({ length: 12 }, (_, i) => ({ file: 'app.tsx', line: i + 1, fn: `frame${i}` })),
            },
          ],
        }),
      },
    );
    const text = errs.join('\n');
    expect(text).toMatch(
      /^  launch {6}2 general device error-level records \(not confirmed app errors\); inspect with stim logs --errors --source device$/m,
    );
    expect(text).toMatch(/^  launch {6}a redbox from the app$/m);
    expect(text).toContain('Error stack:');
    expect(text).toContain('at frame9 (app.tsx:10)');
    expect(text).not.toContain('at frame10');
    expect(text).toContain('... 2 more frames');
    expect(text).toContain('stim logs --source all');
    expect(text).not.toMatch(/Failed to send CA Event/);
    expect(text).not.toMatch(/NSBundle/);
  });

  test.each(['default', 'phone'])('an unverified launch reports errors and its recovery slot (%s)', async (slot) => {
    reserve();
    const { errs, exitCode } = await run(
      { slot },
      {
        verifyLaunch: async () => ({
          fatal: true,
          waitedMs: 2500,
          processAlive: false,
          errors: [{ src: 'device', proc: 'SpringBoard', msg: 'attention client lost event tag' }],
        }),
      },
    );
    expect(exitCode).toBe(1);
    expect(errs.join('\n')).toMatch(/attention client lost event tag/);
    expect(errs.join('\n')).toContain(`run \`stim ios${slot === 'default' ? '' : ` --slot ${slot}`}\` again`);
    expect(errs.join('\n')).toContain('about a minute or longer');
    expect(errs.join('\n')).toContain('Run `stim logs --errors` again');
  });

  // The first bundle never loaded, so this app is not a Metro peer and no
  // websocket reload reaches it. Sending the agent to `stim reload ios` here
  // costs it two wasted round trips before it reaches the device's own button.
  test('a Metro build failure with a live native process routes to the error screen, not a Metro reload', async () => {
    reserve();
    const { errs, exitCode } = await run(
      {},
      {
        verifyLaunch: async () => ({
          fatal: true,
          processAlive: true,
          errors: [{ src: 'metro', msg: 'Unable to resolve module ./missing' }],
        }),
      },
    );
    const text = errs.join('\n');
    expect(exitCode).toBe(1);
    expect(text).toMatch(/native app is still running/);
    expect(text).toContain("press Reload on the app's own error screen");
    expect(text).toContain('agent-device snapshot -i --platform ios --udid');
    expect(text).not.toContain('then run `stim reload ios`');
    expect(text).not.toContain('agent-device metro reload --metro-port');
    expect(text).toMatch(/Do not run `stim ios` unless native inputs changed or the app process exits/);
  });

  test('delivered bundle with unavailable device logs remains unverified without a false Metro diagnosis', async () => {
    reserve();
    const { logs, errs, exitCode } = await run(
      { json: true },
      { verifyLaunch: async () => ({ verified: false, record: { event: 'bundle_response_finished' } }) },
    );
    expect(exitCode).toBe(null);
    expect(parseFirst(logs).launched).toBe('unverified');
    expect(errs.join('\n')).toContain('bundle delivered, but device log evidence is unavailable');
    expect(errs.join('\n')).toContain('Run `stim status`, then `stim logs --errors`');
    expect(errs.join('\n')).not.toContain('no bundle request reached');
  });

  test('unverified timeout after a failed manifest request reports the manifest failure', async () => {
    reserve();
    const { logs, errs, exitCode } = await run(
      { json: true },
      {
        verifyLaunch: async () => ({
          verified: false,
          timedOut: true,
          manifestFailure: { elapsedMs: 15000 },
        }),
      },
    );
    expect(exitCode).toBe(null);
    expect(parseFirst(logs).launched).toBe('unverified');
    expect(errs.join('\n')).toContain('manifest endpoint');
    expect(errs.join('\n')).toContain('15s');
    expect(errs.join('\n')).not.toContain('HTTP 200');
    expect(errs.join('\n')).toContain('runtimeVersion.policy: "fingerprint"');
    expect(errs.join('\n')).not.toContain('no bundle request reached');
  });

  test('unverified coverage still reports captured app errors', async () => {
    reserve();
    const { logs, errs, exitCode } = await run(
      {},
      {
        verifyLaunch: async () => ({
          verified: false,
          record: { event: 'bundle_response_finished' },
          errors: [{ src: 'metro', msg: 'ERROR [Error: root render failed]' }],
        }),
      },
    );
    expect(exitCode).toBe(null);
    expect(errs.join('\n')).toContain('root render failed');
    expect(logs[0]).toMatch(/^WARNING: .*app errors detected/);
  });

  test('a bare unverified launch exits 0 and gives a relaunch remedy', async () => {
    reserve();
    const { logs, errs, exitCode } = await run(
      { json: true },
      {
        verifyLaunch: async () => ({ verified: false, timedOut: true, waitedMs: 20000 }),
        detectIsExpo: () => true,
      },
    );
    expect(exitCode).toBe(null);
    expect(parseFirst(logs).launched).toBe('unverified');
    const text = errs.join('\n');
    expect(text).toMatch(/UNVERIFIED/);
    expect(text).not.toMatch(/DEVELOPMENT SERVERS/);
    expect(text).toMatch(/Re-launch: xcrun simctl launch/);
  });

  test('a dev-client stall carries the exact openurl to retry without an alert step', async () => {
    reserve();
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'fixture',
        dependencies: { expo: '52.0.0', 'expo-dev-client': '5.0.0' },
      }),
    );
    writeFileSync(join(root, 'app.json'), JSON.stringify({ expo: { scheme: 'fixture' } }));
    const { errs, logs } = await run(
      { json: true },
      {
        devClientScheme,
        verifyLaunch: async () => ({ verified: false, timedOut: true, waitedMs: 20000 }),
      },
    );
    const text = errs.join('\n');
    expect(text).not.toMatch(/Open in/);
    expect(text).toMatch(/DEVELOPMENT SERVERS/);
    expect(text).toMatch(new RegExp(`xcrun simctl openurl ${UDID}`));
    expect(text).toMatch(/fixture:\/\/expo-development-client/);
    expect(parseFirst(logs).launched).toBe('unverified');
  });

  test('the collector is attached BEFORE the poll: its 20s are the ones worth logging', async () => {
    reserve();
    const { calls } = await run({});
    expect(calls.order.indexOf('replaceCollector') < calls.order.indexOf('verifyLaunch')).toBeTruthy();
  });

  test('the outcome lands in the timeline, not only on stderr', async () => {
    reserve();
    await run({}, { verifyLaunch: async () => ({ verified: false, timedOut: true, waitedMs: 20000 }) });
    const record = buildRecords().find((r) => r.event === 'launch_unverified');
    expect(record).toBeTruthy();
    assert(record);
    expect(record.level).toBe('warn');
    expect(record.msg).toMatch(/no bundle request .* reached this workspace's Metro on port 8082/);

    const fresh = await run({});
    expect(fresh.exitCode).toBe(null);
    expect(buildRecords().some((r) => r.event === 'launch_verified' && r.level === 'info')).toBeTruthy();
  });

  test('the outcome line on stdout says UNVERIFIED rather than a plain OK', async () => {
    reserve();
    const { logs } = await run({}, { verifyLaunch: async () => ({ verified: false, timedOut: true }) });
    expect(logs[0]).toMatch(/UNVERIFIED/);
    expect(logs[0]).toContain(phaseLine('metro', 'state unverified on port 8082'));
  });
});

describe('global workspace storage', () => {
  test('workspace storage is prepared before the device, the gate or the build log', async () => {
    reserve();
    const { calls } = await run({});
    expect(calls.args.ensureWorkspaceStorage).toBe(root);
    expect(calls.order[0]).toBe('ensureWorkspaceStorage');
  });

  test('the default seam creates global storage without touching the project', async () => {
    const notes: string[] = [];
    const project = '/definitely/not/a/checkout';
    const result = await ensureWorkspaceStorageSafely(project, { note: (l) => notes.push(l) });
    expect(typeof result).toBe('string');
    expect(existsSync(join(project, '.stim'))).toBe(false);
    expect(notes).toEqual([]);
  });
});

describe('a cached app that cannot bind its own frameworks', () => {
  const dyldCrash = (termination: object) => ({
    src: 'device',
    level: 'fatal',
    event: 'native_crash',
    msg: 'Native crash',
    rawReport: `{}\n${JSON.stringify({ termination })}`,
  });
  const bundle =
    '/Users/USER/Library/Developer/CoreSimulator/Devices/D/data/Containers/Bundle/Application/A/Fixture.app';
  const unbound = dyldCrash({
    namespace: 'DYLD',
    indicator: 'Symbol missing',
    reasons: [
      'Symbol not found: __ZN8facebook6hermes3cdp11CDPDebugAPI17addConsoleMessageENS1_14ConsoleMessageE',
      `Referenced from: <A> ${bundle}/Frameworks/React.framework/React`,
      `Expected in:     <B> ${bundle}/Frameworks/hermesvm.framework/hermesvm`,
    ],
  });
  const fatalLaunch = async () => ({ verified: false, fatal: true, processAlive: false, waitedMs: 1000 });

  async function launchWithCrash(crash: NdjsonRecord, overrides: LooseDeps = {}) {
    reserve();
    const read = vi.spyOn(crashDiagnostics, 'captureNativeCrashes').mockResolvedValue([crash]);
    try {
      return await run({ json: true }, { verifyLaunch: fatalLaunch, ...overrides });
    } finally {
      read.mockRestore();
    }
  }

  test('a cache hit that dies this way is evicted and the run names the entry to rebuild', async () => {
    const { calls, logs, exitCode } = await launchWithCrash(unbound, {
      resolveBuild: () => join(tmpHome, 'build-cache', 'ios', 'k', 'Fixture.app'),
    });
    expect(exitCode).toBe(1);
    expect(calls.args.evictBuild).toEqual({ platform: 'ios', key: `${FINGERPRINT}-debug-sim-arm64` });
    const failure = parseFirst(logs);
    expect(failure.code).toBe('STIM_LAUNCH_FAILED');
    expect(failure.message).toContain('CDPDebugAPI');
    expect(failure.remedy).toContain(`${FINGERPRINT}-debug-sim-arm64`);
  });

  test('a launch command that reports the dyld failure itself evicts the cache hit too', async () => {
    const { calls, logs, exitCode } = await launchWithCrash(unbound, {
      resolveBuild: () => join(tmpHome, 'build-cache', 'ios', 'k', 'Fixture.app'),
      launchIosApp: () => ({ failed: true, reason: 'simctl launch failed' }),
    });
    expect(exitCode).toBe(1);
    expect(calls.args.evictBuild).toEqual({ platform: 'ios', key: `${FINGERPRINT}-debug-sim-arm64` });
    expect(parseFirst(logs).message).toContain('CDPDebugAPI');
  });

  test('an app built by this run is left in the cache', async () => {
    const { calls, exitCode } = await launchWithCrash(unbound);
    expect(exitCode).toBe(1);
    expect(calls.order).not.toContain('evictBuild');
  });

  test('a dyld failure that the stored bytes did not cause leaves a cache hit alone', async () => {
    const { calls, exitCode } = await launchWithCrash(
      dyldCrash({
        namespace: 'DYLD',
        indicator: 'Library missing',
        reasons: ['Library not loaded: /usr/lib/libSystem.B.dylib', `Referenced from: <A> ${bundle}/Fixture`],
      }),
      { resolveBuild: () => join(tmpHome, 'build-cache', 'ios', 'k', 'Fixture.app') },
    );
    expect(exitCode).toBe(1);
    expect(calls.order).not.toContain('evictBuild');
  });
});

describe('an app that iOS 27 stops for not adopting UIScene', () => {
  const sceneTrap = {
    src: 'device',
    level: 'fatal',
    event: 'native_crash',
    msg: 'Native crash: EXC_BREAKPOINT / SIGTRAP',
    stack: [
      { file: 'UIKitCore', fn: '___UIApplicationEvaluateRuntimeIssueForNoSceneLifecycleAdoption_block_invoke + 712' },
    ],
  };

  const IOS_27 = {
    identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-27-0',
    name: 'iOS 27.0',
    version: '27.0',
    supportedDeviceTypes: [],
  };

  async function launchWithCrash(crash: NdjsonRecord, overrides: LooseDeps = {}) {
    reserve();
    const read = vi.spyOn(crashDiagnostics, 'captureNativeCrashes').mockResolvedValue([crash]);
    try {
      return await run(
        { json: true },
        {
          verifyLaunch: async () => ({
            verified: false,
            fatal: true,
            processAlive: false,
            waitedMs: 1000,
            errors: [crash],
          }),
          ...overrides,
        },
      );
    } finally {
      read.mockRestore();
    }
  }

  test('names the cause and an older installed runtime instead of fixing the crash', async () => {
    const { logs, errs, exitCode } = await launchWithCrash(sceneTrap, {
      listIosRuntimes: () => [...RUNTIMES, IOS_27],
    });
    expect(exitCode).toBe(1);
    const failure = parseFirst(logs);
    expect(failure.code).toBe('STIM_LAUNCH_FAILED');
    expect(failure.message).toContain('UIScene');
    expect(failure.remedy).toContain(
      'stim ios --remote local --runtime 26.5 --device-type "iPhone 17 Pro" --slot ios26-5',
    );
    expect(failure.remedy).not.toContain('27.0');
    expect(errs.join('\n')).not.toContain('Fix the crash');
  });

  test('without an older runtime it names the runtime install', async () => {
    const { logs } = await launchWithCrash(sceneTrap, {
      listIosRuntimes: () => [IOS_27],
    });
    expect(parseFirst(logs).remedy).toContain('--install-runtime');
  });

  test('a native app with no process probe or crash report is recognized by the error UIKit logs', async () => {
    reserve();
    const dir = workspaceLogsDir(root);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'device.ndjson'),
      `${JSON.stringify({
        ts: Date.now() + 60_000,
        src: 'device',
        level: 'error',
        msg: 'failure in void _UIApplicationEvaluateRuntimeIssueForNoSceneLifecycleAdoption(void)_block_invoke (UIApplication_RuntimeIssues.m:106) : Application failed to launch: UIScene life cycle is required for apps built with this SDK.',
      })}\n`,
    );
    const { logs, errs, exitCode } = await run(
      { configuration: 'Debug', json: true },
      {
        runtimePlan: iosProcessRuntime(async () => ({ ok: true, prepared: { metroPort: null } })),
        verifyReleaseLaunch: async () => ({ verified: false, reason: 'no-pid', waitedMs: 0 }),
      },
    );
    expect(exitCode).toBe(1);
    expect(parseFirst(logs).message).toContain('UIScene');
    expect(errs.join('\n')).not.toContain('readiness was not established');
  });

  test('a launch that simctl itself reports as rejected by UIKit gets the same remedy', async () => {
    const { logs, exitCode } = await launchWithCrash(
      { src: 'device', level: 'fatal', event: 'native_crash', msg: 'Native crash' },
      {
        launchIosApp: () => ({
          failed: true,
          reason: 'Application failed to launch: UIScene life cycle is required for apps built with this SDK.',
        }),
      },
    );
    expect(exitCode).toBe(1);
    expect(parseFirst(logs).remedy).toContain('--runtime');
  });

  test('another native crash keeps the generic remedy', async () => {
    const { logs, errs } = await launchWithCrash({ ...sceneTrap, stack: [{ file: 'App', fn: 'main' }] });
    expect(parseFirst(logs).message).toBe('The app failed its launch readiness check.');
    expect(errs.join('\n')).toContain('Fix the crash');
  });
});

describe('the cache', () => {
  test('a hit skips prebuild, pods AND xcodebuild entirely', async () => {
    reserve();
    const cachedApp = join(tmpHome, 'build-cache', 'ios', 'k', 'Fixture.app');
    const { exitCode, calls, logs } = await run(
      { json: true },
      {
        resolveBuild: () => cachedApp,
        planPrebuild: () => 'generate',
        readPodState: () => ({ hasPodfile: true, lockText: 'A', manifestText: 'B' }),
      },
    );
    expect(exitCode).toBe(null);
    expect(!calls.order.includes('buildIos')).toBeTruthy();
    expect(!calls.order.includes('runPrebuild')).toBeTruthy();
    expect(!calls.order.includes('runPodInstall')).toBeTruthy();
    expect(!calls.order.includes('storeBuild')).toBeTruthy();
    expect(calls.args.installIosApp.appPath).toBe(cachedApp);
    const facts = parseFirst(logs);
    expect(facts.cacheHit).toBe('local');
    expect(facts.appPath).toBe(cachedApp);
  });

  test('an indexed fingerprint whose background check disagrees warns at the end of the run', async () => {
    reserve();
    const { exitCode, stderr } = await run(
      {},
      {
        resolveBuild: () => '/cache/Fixture.app',
        fingerprintForBuild: async () => ({
          fingerprint: iosFingerprint(FINGERPRINT, { from: 'index' }),
          check: {
            join: async () => ({ status: 'disagreed', recorded: FINGERPRINT, current: 'ffee0011' }),
            settle: async () => ({ status: 'disagreed', recorded: FINGERPRINT, current: 'ffee0011' }),
            cancel: async () => {},
          },
        }),
      },
    );
    expect(exitCode).toBe(null);
    expect(stderr).toMatch(/matches a recorded fingerprint/);
    expect(stderr).toMatch(/recorded fingerprint a3f9b1\.\. no longer matches the tree \(ffee0011\)/);
    expect(buildRecords().find((entry) => entry.event === 'fingerprint_index_disagreement')).toMatchObject({
      recorded: FINGERPRINT,
      current: 'ffee0011',
    });
  });

  test('cancelling an acquired iOS cache hit releases its install copy and joins the fingerprint check', async () => {
    reserve();
    const temporary = join(tmpHome, 'cache-hit-swap');
    const appPath = join(temporary, 'Fixture.app');
    const cancel = vi.fn<() => Promise<void>>(async () => {});
    const { exitCode, calls, logs } = await run(
      { json: true, configuration: 'Release' },
      {
        resolveBuild: () => join(tmpHome, 'cached', 'Fixture.app'),
        fingerprintForBuild: async () => ({
          fingerprint: iosFingerprint(FINGERPRINT, { from: 'index' }),
          check: { join: async () => ({ status: 'confirmed' }), settle: async () => ({ status: 'confirmed' }), cancel },
        }),
        swapJsBundle: async () => {
          mkdirSync(appPath, { recursive: true });
          const [claim] = readClaimSet(join(workspaceDir(root), 'native-run.lock')).live;
          assert(claim);
          requestNativeRunCancel(root, claim.claimId);
          process.emit('SIGINT');
          return { ok: true, appPath, tmpDir: temporary };
        },
      },
    );
    expect(exitCode).toBe(130);
    expect(parseFirst(logs)).toMatchObject({ code: 'STIM_CANCELLED' });
    expect(calls.order).not.toContain('installIosApp');
    expect({ cancelledCheck: cancel.mock.calls.length, retainedCopy: existsSync(temporary) }).toEqual({
      cancelledCheck: 1,
      retainedCopy: false,
    });
  });

  test('--no-build-cache computes a fresh fingerprint without consulting the index', async () => {
    reserve();
    const consulted: (boolean | undefined)[] = [];
    await run(
      { buildCache: false },
      {
        fingerprintForBuild: async (_root, _target, { consult }) => {
          consulted.push(consult);
          return { fingerprint: iosFingerprint(FINGERPRINT), check: null };
        },
      },
    );
    expect(consulted).toEqual([false]);
  });

  test('a hit reads the bundle id from the cached binary, not from the config', async () => {
    reserve();
    const { calls } = await run(
      {},
      {
        resolveBuild: () => '/cache/Fixture.app',
        readBundleId: () => 'com.example.fromplist',
        detectBundleId: () => 'com.example.fromconfig',
      },
    );
    expect(calls.args.launchIosApp.bundleId).toBe('com.example.fromplist');
  });

  test('a stored build keeps its bundle id, so the next hit launches without reading the binary', async () => {
    reserve();
    const realCache = { resolveBuild, storeBuild };
    mkdirSync(join(root, 'build', 'Fixture.app'), { recursive: true });
    writeFileSync(join(root, 'build', 'Fixture.app', 'Info.plist'), 'plist');
    const first = await run({}, realCache);
    expect(first.calls.order).toContain('buildIos');

    const second = await run({}, realCache);
    expect(second.calls.order).not.toContain('buildIos');
    expect(second.calls.order).not.toContain('readBundleId');
    expect(second.calls.args.launchIosApp.bundleId).toBe('com.example.app');
  });

  test('a miss runs prebuild, then pods, then a RE-fingerprint, then the build, then stores it', async () => {
    reserve();
    const { exitCode, calls, appPath } = await run(
      {},
      {
        detectIsExpo: () => true,
        planPrebuild: () => 'generate',
        readPodState: () => ({ hasPodfile: true, lockText: 'A', manifestText: 'B' }),
      },
    );
    expect(exitCode).toBe(null);
    const order = calls.order.filter((c) =>
      [
        'fingerprint',
        'runPrebuild',
        'runPodInstall',
        'buildIos',
        'storeBuild',
        'installIosApp',
        'launchIosApp',
      ].includes(c),
    );
    expect(order).toEqual([
      'fingerprint',
      'runPrebuild',
      'runPodInstall',
      'fingerprint',
      'buildIos',
      'fingerprint',
      'storeBuild',
      'installIosApp',
      'launchIosApp',
    ]);
    expect(calls.args.storeBuild.path).toBe(appPath);
    expect(calls.args.storeBuild.platform).toBe('ios');
  });

  test('--no-build-cache looks nothing up: not the local cache, not the provider', async () => {
    reserve();
    let activeReport: ReturnType<typeof buildReport> | undefined;
    const cachedApp = join(tmpHome, 'build-cache', 'ios', 'k', 'Fixture.app');
    const { exitCode, calls, logs } = await run(
      { json: true, buildCache: false },
      {
        storeBuild: (_platform, _key, path) => {
          const active = parseActiveBuild(readWorkspaceState(root)?.[ACTIVE_BUILD_KEY]);
          assert(active);
          activeReport = buildReport(active, { state: 'running', history: undefined });
          return path;
        },
        resolveBuild: () => {
          throw new Error('the local cache must not be consulted');
        },
        loadProjectProvider: async () => ({ provider: { easCli: '/fixture/eas' }, name: 'eas' }),
        resolveRemote: () => {
          throw new Error('the provider must not be consulted');
        },
      },
    );
    expect(exitCode).toBe(null);
    expect(calls.order.includes('buildIos')).toBeTruthy();
    expect(!calls.order.includes('resolveRemote')).toBeTruthy();
    const facts = parseFirst(logs);
    expect(facts.cacheHit).toBe(false);
    expect(facts.cacheSkipped).toBe(true);
    expect(activeReport).toMatchObject({ outcome: 'cold', outcomeKnown: true });
    expect(activeReport).not.toHaveProperty('cacheLookupOutcome');
    expect(!facts.appPath.startsWith(cachedApp)).toBeTruthy();
  });

  test('--no-build-cache still STORES -- over the entry it was told not to trust -- and still uploads', async () => {
    reserve();
    const { exitCode, calls } = await run(
      { buildCache: false },
      {
        loadProjectProvider: async () => ({ provider: { easCli: '/fixture/eas' }, name: 'eas' }),
      },
    );
    expect(exitCode).toBe(null);
    expect(calls.args.storeBuild.options).toEqual({
      overwrite: true,
      inputs: { schema: FINGERPRINT_SCHEMA, hash: FINGERPRINT, inputs: [] },
    });
    expect(calls.order.includes('uploadRemote')).toBeTruthy();
  });

  test('a default run stores without overwriting: two worktrees at the same fingerprint agree', async () => {
    reserve();
    const { calls } = await run({});
    expect(calls.args.storeBuild.options).toEqual({
      overwrite: false,
      inputs: { schema: FINGERPRINT_SCHEMA, hash: FINGERPRINT, inputs: [] },
    });
  });

  test('a build that follows a failed swap REPLACES the entry that just failed (Android form)', async () => {
    reserve();
    const cached = join(root, 'cached', 'Fixture.app');
    const { exitCode, calls } = await run(
      { configuration: 'Release' },
      {
        resolveBuild: () => cached,
        swapJsBundle: async () => ({ ok: false, step: 'codesign', reason: 'the seal would not take', lastLines: [] }),
      },
    );
    expect(exitCode).toBe(null);
    expect(calls.order.includes('buildIos')).toBeTruthy();
    expect(calls.args.storeBuild.options).toEqual({
      overwrite: true,
      inputs: { schema: FINGERPRINT_SCHEMA, hash: FINGERPRINT, inputs: [] },
    });
  });

  test('a cache store that fails does not fail a successful build', async () => {
    reserve();
    const { exitCode, errs, calls } = await run(
      {},
      {
        storeBuild: () => {
          throw new Error('no space left on device');
        },
      },
    );
    expect(exitCode).toBe(null);
    expect(calls.order.includes('launchIosApp')).toBeTruthy();
    expect(errs.join('\n')).toMatch(/Could not store the build/);
  });
});

describe('the remote cache', () => {
  const provider = (name = 'eas') => ({ provider: { easCli: '/fixture/eas' }, name });

  test('a LOCAL hit never consults the provider at all', async () => {
    reserve();
    const { calls } = await run({}, { resolveBuild: () => '/cache/Fixture.app' });
    expect(!calls.order.includes('loadProjectProvider')).toBeTruthy();
    expect(!calls.order.includes('resolveRemote')).toBeTruthy();
  });

  test('a bare RN project never has its config read: the community CLI has no provider concept', async () => {
    reserve();
    const { calls } = await run({}, { detectIsExpo: () => false });
    expect(calls.args.loadProjectProvider.isExpo).toBe(false);
    expect(!calls.order.includes('resolveRemote')).toBeTruthy();
  });

  test('an Expo project with no provider configured builds exactly as before', async () => {
    reserve();
    const { exitCode, calls, errs } = await run({}, { detectIsExpo: () => true });
    expect(exitCode).toBe(null);
    expect(!calls.order.includes('resolveRemote')).toBeTruthy();
    expect(!calls.order.includes('uploadRemote')).toBeTruthy();
    expect(errs.filter((line) => line.startsWith(phaseLine('cache', '')))).toEqual([
      phaseLine('cache', 'miss: no earlier build of this project in the cache to compare with'),
      phaseLine('cache', 'compilation cache unavailable; Xcode did not report reliable statistics'),
    ]);
  });

  test('a remote HIT is stored into the local cache and installed, without building', async () => {
    reserve();
    const remoteApp = join(root, 'downloaded', 'Fixture.app');
    const storedApp = join(tmpHome, 'build-cache', 'ios', 'key', 'Fixture.app');
    const stored: { platform: unknown; key: unknown; path: unknown; options: unknown }[] = [];
    const { exitCode, calls, logs, errs } = await run(
      { json: true },
      {
        detectIsExpo: () => true,
        loadProjectProvider: async () => provider(),
        resolveRemote: async () => ({ appPath: remoteApp }),
        storeBuild: (platform, key, path, options) => {
          stored.push({ platform, key, path, options });
          return storedApp;
        },
      },
    );
    expect(exitCode).toBe(null);
    expect(!calls.order.includes('buildIos')).toBeTruthy();
    expect(!calls.order.includes('runPrebuild')).toBeTruthy();
    expect(stored.length).toBe(1);
    const storedEntry = stored[0];
    assert(storedEntry);
    expect(storedEntry.path).toBe(remoteApp);
    expect(storedEntry.key).toBe(calls.args.resolveBuild.key);
    expect(calls.args.installIosApp.appPath).toBe(storedApp);
    expect(errs.join('\n')).toMatch(/^  cache {7}remote hit \(eas\) -> stored locally \(\d+ms\)$/m);
    const facts = parseFirst(logs);
    expect(facts.cacheHit).toBe('remote');
    expect(facts.appPath).toBe(storedApp);
    const stateAfter = readWorkspaceState(root);
    assert(stateAfter?.lastBuild);
    expect(stateAfter.lastBuild.cacheHit).toBe('remote');
  });

  test("the provider is asked with this workspace's fingerprint and platform", async () => {
    reserve();
    const { calls } = await run({}, { detectIsExpo: () => true, loadProjectProvider: async () => provider('./p.cjs') });
    expect(calls.args.resolveRemote.platform).toBe('ios');
    expect(calls.args.resolveRemote.fingerprintHash).toBe(FINGERPRINT);
    expect(calls.args.resolveRemote.projectRoot).toBe(root);
  });

  test('a remote MISS builds, stores locally, and uploads the result', async () => {
    reserve();
    const { exitCode, calls, errs, appPath } = await run(
      {},
      {
        detectIsExpo: () => true,
        loadProjectProvider: async () => provider(),
      },
    );
    expect(exitCode).toBe(null);
    const relevant = calls.order.filter((c) =>
      ['resolveBuild', 'resolveRemote', 'buildIos', 'storeBuild', 'uploadRemote', 'installIosApp'].includes(c),
    );
    expect(relevant).toEqual([
      'resolveBuild',
      'resolveRemote',
      'buildIos',
      'storeBuild',
      'uploadRemote',
      'installIosApp',
    ]);
    expect(calls.args.uploadRemote.buildPath).toBe(appPath);
    expect(calls.args.uploadRemote.fingerprintHash).toBe(FINGERPRINT);
    expect(errs.join('\n')).toMatch(/^  cache {7}uploaded \(eas\)$/m);
  });

  test('an install failure waits for its EAS upload to settle before returning', async () => {
    reserve();
    let settleUpload: (value: { failed: string }) => void = () => {};
    const upload = new Promise<{ failed: string }>((resolve) => {
      settleUpload = resolve;
    });
    let markInstalled: () => void = () => {};
    const installed = new Promise<void>((resolve) => {
      markInstalled = resolve;
    });
    let installationStarted = false;
    let returned = false;
    const pending = run(
      {},
      {
        detectIsExpo: () => true,
        loadProjectProvider: async () => ({
          provider: { easCli: '/fixture/eas' },
          name: 'EAS',
        }),
        uploadRemote: () => upload,
        installIosApp: () => {
          installationStarted = true;
          markInstalled();
          return { failed: true, code: 'STIM_INSTALL_FAILED', reason: 'fixture install refused' };
        },
      },
    ).finally(() => {
      returned = true;
    });
    try {
      await installed;
      await vi.advanceTimersByTimeAsync(20);
      expect(installationStarted).toBe(true);
      expect(returned).toBe(false);
    } finally {
      settleUpload({ failed: 'EAS cache upload cancelled' });
      await pending;
    }
    expect((await pending).exitCode).toBe(1);
    expect(installationStarted).toBe(true);
  });

  test('preserves the first cleanup refusal while joining the prepared artifact cleanup', async () => {
    reserve();
    const first = new WorkspaceProcessCleanupError([], 'Install cleanup unresolved', 'Inspect the child.');
    const later = new WorkspaceProcessCleanupError([], 'Upload cleanup unresolved', 'Inspect the child.');
    const cancel = vi.fn<() => Promise<void>>(async () => {
      throw later;
    });
    const upload = vi.fn<NonNullable<IosDeps['uploadRemote']>>(async () => {
      throw later;
    });
    const temporary = join(tmpHome, 'prepared-retained-copy');
    const { deps, calls } = harness({
      detectIsExpo: () => true,
      loadProjectProvider: async () => ({ provider: { easCli: '/fixture/eas' }, name: 'EAS' }),
      fingerprintForBuild: async () => ({
        fingerprint: iosFingerprint(FINGERPRINT),
        check: { join: async () => ({ status: 'confirmed' }), settle: async () => ({ status: 'confirmed' }), cancel },
      }),
      uploadRemote: upload,
      installIosApp: () => {
        throw first;
      },
    });
    const registry = deps.projectRegistry;
    assert(registry);
    deps.projectRegistry = {
      ...registry,
      selectIos(path) {
        const selected = registry.selectIos(path);
        if ('problem' in selected) return selected;
        return {
          ...selected,
          load: async (settings) => {
            const project = await selected.load(settings);
            return {
              ...project,
              artifact(context) {
                const recipe = project.artifact(context);
                return {
                  ...recipe,
                  materialize: async (appPath, options) => {
                    const result = await recipe.materialize(appPath, options);
                    if (options.fresh && result) {
                      const copy = join(temporary, 'Fixture.app');
                      mkdirSync(copy, { recursive: true });
                      writeFileSync(join(copy, 'Info.plist'), 'retained app bytes');
                      options.ownTemporary(temporary);
                      return copy;
                    }
                    return result;
                  },
                };
              },
            };
          },
        };
      },
    };
    await expect(runIosOperation(testContext(), root, { json: true }, deps as IosDeps)).rejects.toBe(first);
    expect(calls.order).toContain('buildIos');
    expect(upload).toHaveBeenCalledOnce();
    expect(upload.mock.calls[0]?.[0]?.buildPath).toBe(join(temporary, 'Fixture.app'));
    expect(cancel).toHaveBeenCalledOnce();
    expect(readFileSync(join(temporary, 'Fixture.app', 'Info.plist'), 'utf8')).toBe('retained app bytes');
  });

  test('an acquisition exception joins its background fingerprint before returning', async () => {
    reserve();
    const failure = new WorkspaceProcessCleanupError([], 'Build cleanup unresolved', 'Inspect the child.');
    let entered!: () => void;
    let finish!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const cancel = vi.fn<() => Promise<void>>(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
          entered();
        }),
    );
    const { deps } = harness({
      fingerprintForBuild: async () => ({
        fingerprint: iosFingerprint(FINGERPRINT, { from: 'index' }),
        check: { join: async () => ({ status: 'confirmed' }), settle: async () => ({ status: 'confirmed' }), cancel },
      }),
      buildIos: async () => {
        throw failure;
      },
    });
    let returned = false;
    const pending = runIosOperation(testContext(), root, { json: true }, deps as IosDeps)
      .catch((error: unknown) => error)
      .finally(() => {
        returned = true;
      });
    await started;
    expect(returned).toBe(false);
    finish();
    expect(await pending).toBe(failure);
    expect(cancel).toHaveBeenCalledOnce();
  });

  test('a provider that THROWS degrades to a local-only run with a note', async () => {
    reserve();
    const { exitCode, calls, errs } = await run(
      {},
      {
        detectIsExpo: () => true,
        loadProjectProvider: async () => provider(),
        resolveRemote: async () => ({ failed: 'EAS session expired' }),
      },
    );
    expect(exitCode).toBe(null);
    expect(calls.order.includes('buildIos')).toBeTruthy();
    expect(errs.join('\n')).toMatch(/cache.*EAS session expired.*building instead/);
  });

  test('a provider timeout exits only after releasing the native-run claim, even when stdout flushes immediately', async () => {
    reserve();
    const claimsAtExit: number[] = [];
    const flush = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(
        (
          _chunk,
          encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void),
          callback?: (error?: Error | null) => void,
        ) => {
          if (typeof encodingOrCallback === 'function') encodingOrCallback();
          else callback?.();
          return true;
        },
      );
    let result;
    try {
      result = await run(
        {},
        {
          detectIsExpo: () => true,
          loadProjectProvider: async () => provider(),
          resolveRemote: async () => ({ timedOut: true }),
        },
        () => claimsAtExit.push(readClaimSet(join(workspaceDir(root), 'native-run.lock')).live.length),
      );
    } finally {
      flush.mockRestore();
    }
    expect(result.calls.order.includes('buildIos')).toBeTruthy();
    expect(result.errs.join('\n')).toMatch(/did not answer within 30s; building instead/);
    expect(result.exitCode).toBe(0);
    expect(claimsAtExit).toEqual([0]);
  });

  test('a remote hit that cannot be stored locally is still installed from where it landed', async () => {
    reserve();
    const remoteApp = join(root, 'downloaded', 'Fixture.app');
    const { exitCode, calls, errs } = await run(
      {},
      {
        detectIsExpo: () => true,
        loadProjectProvider: async () => provider(),
        resolveRemote: async () => ({ appPath: remoteApp }),
        storeBuild: () => {
          throw new Error('no space left on device');
        },
      },
    );
    expect(exitCode).toBe(null);
    expect(calls.args.installIosApp.appPath).toBe(remoteApp);
    expect(errs.join('\n')).toMatch(/could not be stored locally/);
  });

  test('a logged-out EAS session skips the remote tier and says so, once', async () => {
    reserve();
    const { exitCode, calls, errs } = await run(
      {},
      {
        detectIsExpo: () => true,
        loadProjectProvider: async () => ({ ...provider(), owner: 'th3rd-wave' }),
        checkEasAuth: async () => ({ failed: true, code: 'logged-out', reason: 'Not logged in' }),
      },
    );
    expect(exitCode).toBe(null);
    expect(calls.order.includes('buildIos')).toBeTruthy();
    expect(!calls.order.includes('resolveRemote')).toBeTruthy();
    expect(!calls.order.includes('uploadRemote')).toBeTruthy();
    const lines = errs
      .join('\n')
      .split('\n')
      .filter((l) => /eas is not authenticated/.test(l));
    expect(lines.length).toBe(1);
    expect(lines[0]).toMatch(/eas login/);
    expect(lines[0]).toMatch(/EXPO_TOKEN/);
    expect(lines[0]).toMatch(/local cache only/);
  });

  test('the session is checked with the owner the config named, and only once', async () => {
    reserve();
    const asked: CheckEasAuthArgs[] = [];
    await run(
      {},
      {
        detectIsExpo: () => true,
        loadProjectProvider: async () => ({ ...provider(), owner: 'th3rd-wave' }),
        checkEasAuth: async (args) => {
          asked.push(args);
          return { ok: true, account: 'janic' };
        },
      },
    );
    expect(asked.length).toBe(1);
    const askedEntry = asked[0];
    assert(askedEntry);
    expect(askedEntry.owner).toBe('th3rd-wave');
    expect(askedEntry.projectRoot).toBe(root);
  });

  test('a custom provider is never asked about EAS at all', async () => {
    reserve();
    let asked = false;
    const { calls } = await run(
      {},
      {
        detectIsExpo: () => true,
        loadProjectProvider: async () => provider('./p.cjs'),
        checkEasAuth: async () => {
          asked = true;
          return { failed: true, code: 'logged-out' };
        },
      },
    );
    expect(asked).toBe(false);
    expect(calls.order.includes('resolveRemote')).toBeTruthy();
  });

  test('a session that could not be established changes nothing', async () => {
    reserve();
    const { calls, errs } = await run(
      {},
      {
        detectIsExpo: () => true,
        loadProjectProvider: async () => provider(),
        checkEasAuth: async () => ({ unknown: 'eas whoami timed out after 15000ms' }),
      },
    );
    expect(calls.order.includes('resolveRemote')).toBeTruthy();
    expect(!/not authenticated/.test(errs.join('\n'))).toBeTruthy();
  });

  test('a session on the wrong account warns, naming both, and still consults the cache', async () => {
    reserve();
    const { calls, errs } = await run(
      {},
      {
        detectIsExpo: () => true,
        loadProjectProvider: async () => ({ ...provider(), owner: 'th3rd-wave' }),
        checkEasAuth: async () => ({ failed: true, code: 'wrong-account', account: 'janic', owner: 'th3rd-wave' }),
      },
    );
    expect(calls.order.includes('resolveRemote')).toBeTruthy();
    const line = errs
      .join('\n')
      .split('\n')
      .find((l) => /janic/.test(l));
    expect(line).toMatch(/th3rd-wave/);
    expect(line).toMatch(/anyway/);
  });

  test('a provider failure that reads as auth gets the auth note, not the generic one', async () => {
    reserve();
    const { errs } = await run(
      {},
      {
        detectIsExpo: () => true,
        loadProjectProvider: async () => provider(),
        checkEasAuth: async () => ({ unknown: 'offline' }),
        resolveRemote: async () => ({ failed: 'Error: Not logged in' }),
      },
    );
    expect(errs.join('\n')).toMatch(/eas is not authenticated \(Error: Not logged in\)/);
    expect(!/could not be used/.test(errs.join('\n'))).toBeTruthy();
  });

  test('a failed upload is a note, never a failed run', async () => {
    reserve();
    const { exitCode, errs, logs } = await run(
      {},
      {
        detectIsExpo: () => true,
        loadProjectProvider: async () => provider(),
        uploadRemote: async () => ({ failed: '403 forbidden' }),
      },
    );
    expect(exitCode).toBe(null);
    expect(logs.length).toBe(1);
    expect(errs.join('\n')).toMatch(/upload failed: 403 forbidden/);
  });
});

describe('single-flight builds', () => {
  const heldBy = (pid = 41233, projectRoot = '/w/app-999') => ({
    held: {
      pid,
      projectRoot,
      startedAt: '2026-08-25T10:00:00.000Z',
      logFile: `${projectRoot}/.stim/logs/build-ios.ndjson`,
    },
    path: '/home/build-locks/ios-key.lock',
  });

  test('the lock is attempted only after BOTH cache levels have missed', async () => {
    reserve();
    const { calls } = await run(
      {},
      {
        detectIsExpo: () => true,
        loadProjectProvider: async () => ({ provider: { easCli: '/fixture/eas' }, name: 'eas' }),
      },
    );
    const order = calls.order.filter((c) =>
      ['resolveBuild', 'resolveRemote', 'acquireBuildLock', 'buildIos', 'storeBuild', 'releaseBuildLock'].includes(c),
    );
    expect(order).toEqual([
      'resolveBuild',
      'resolveRemote',
      'acquireBuildLock',
      'buildIos',
      'storeBuild',
      'releaseBuildLock',
    ]);
    expect(calls.args.acquireBuildLock.platform).toBe('ios');
    expect(calls.args.acquireBuildLock.key).toBe(calls.args.resolveBuild.key);
    expect(calls.args.acquireBuildLock.root).toBe(root);
    expect(calls.args.acquireBuildLock.logFile).toBe(buildLogFile(root));
  });

  test('a local hit never takes the lock: there is nothing to build', async () => {
    reserve();
    const { calls } = await run({}, { resolveBuild: () => '/cache/Fixture.app' });
    expect(!calls.order.includes('acquireBuildLock')).toBeTruthy();
    expect(!calls.order.includes('waitForBuild')).toBeTruthy();
  });

  test('a remote hit never takes the lock either', async () => {
    reserve();
    const { calls } = await run(
      {},
      {
        detectIsExpo: () => true,
        loadProjectProvider: async () => ({ provider: { easCli: '/fixture/eas' }, name: 'eas' }),
        resolveRemote: async () => ({ appPath: '/downloads/Fixture.app' }),
      },
    );
    expect(!calls.order.includes('acquireBuildLock')).toBeTruthy();
  });

  test('--no-build-cache neither waits nor acquires', async () => {
    reserve();
    const { calls } = await run(
      { buildCache: false },
      {
        acquireBuildLock: () => {
          throw new Error('the lock must not be attempted');
        },
        waitForBuild: () => {
          throw new Error('nothing may be waited for');
        },
      },
    );
    expect(calls.order.includes('buildIos')).toBeTruthy();
  });

  test('a lock whose claim needs an identity this process cannot record refuses, and builds nothing', async () => {
    reserve();
    const { exitCode, errs, logs, calls } = await run(
      { json: true },
      {
        acquireBuildLock: () => {
          throw new ClaimUnavailableError('NATIVE_UNAVAILABLE (no prebuilt binary for this platform)');
        },
      },
    );
    expect(exitCode).toBe(1);
    expect(calls.order).not.toContain('buildIos');
    const facts = parseFirst(logs);
    expect(facts.code).toBe('STIM_CLAIM_UNAVAILABLE');
    expect(String(facts.remedy)).toMatch(/unique-pid/);
    expect(errs.join('\n')).not.toMatch(/building anyway/);
  });

  test('the loser waits, installs the artifact, and compiles nothing', async () => {
    reserve();
    const waited = '/cache/ios/key/Fixture.app';
    const { exitCode, calls, logs, stderr } = await run(
      { json: true },
      {
        acquireBuildLock: () => heldBy(41233, '/w/app-999'),
        waitForBuild: async () => ({ hit: waited, waitedMs: 761000 }),
        planPrebuild: () => 'generate',
        readPodState: () => ({ hasPodfile: true, lockText: 'A', manifestText: 'B' }),
      },
    );
    expect(exitCode).toBe(null);
    expect(!calls.order.includes('buildIos')).toBeTruthy();
    expect(!calls.order.includes('runPrebuild')).toBeTruthy();
    expect(!calls.order.includes('runPodInstall')).toBeTruthy();
    expect(!calls.order.includes('storeBuild')).toBeTruthy();
    expect(!calls.order.includes('releaseBuildLock')).toBeTruthy();
    expect(calls.args.installIosApp.appPath).toBe(waited);

    const facts = parseFirst(logs);
    expect(facts.cacheHit).toBe('local');
    expect(facts.waitedForBuild).toEqual({ pid: 41233, ms: 761000 });
    expect(stderr).toMatch(
      /waited 12m41s for \/w\/app-999's build -> installed from cache -- stim guide lifecycle concurrency/,
    );
  });

  test('a run that did not wait reports waitedForBuild: null', async () => {
    reserve();
    const { logs } = await run({ json: true });
    expect(parseFirst(logs).waitedForBuild).toBe(null);
  });

  test('the wait is announced when it starts, naming who is building and what to tail', async () => {
    reserve();
    const { stderr } = await run(
      {},
      {
        acquireBuildLock: () => heldBy(41233, '/w/app-999'),
        waitForBuild: async () => ({ hit: '/cache/Fixture.app', waitedMs: 1000 }),
      },
    );
    expect(stderr).toMatch(/\/w\/app-999/);
    expect(stderr).toMatch(/41233/);
    expect(stderr).toMatch(/is already building[^\n]+ -- stim guide lifecycle concurrency/);
    expect(stderr).toMatch(/build-ios\.ndjson/);
  });

  test('the wait gets the progress line onto stderr as it happens', async () => {
    reserve();
    const { stderr, logs } = await run(
      { json: true },
      {
        acquireBuildLock: () => heldBy(),
        waitForBuild: async ({ out }) => {
          out?.('build       waiting on /w/app-999 (pid 41233, 4m elapsed) -- tail /w/app-999/x.ndjson');
          expect(parseActiveBuild(readWorkspaceState(root)?.[ACTIVE_BUILD_KEY])).toMatchObject({
            phase: 'wait',
            outcome: 'cold',
            missReason: { kind: 'no-baseline' },
          });
          return { hit: '/cache/Fixture.app', waitedMs: 240000 };
        },
      },
    );
    expect(stderr).toMatch(/waiting on \/w\/app-999 \(pid 41233, 4m elapsed\)/);
    expect(logs.length).toBe(1);
  });

  test.each([false, true])('a missing artifact is rebuilt after a released lock: %s', async (released) => {
    reserve();
    let acquires = 0;
    const { exitCode, calls, stderr, logs } = await run(
      { json: true },
      {
        acquireBuildLock: () =>
          ++acquires === 1 ? heldBy() : { acquired: true, path: '/lock', lock: { pid: process.pid } },
        waitForBuild: async () =>
          released
            ? { lockReleased: true as const, waitedMs: 4000 }
            : { builderFailed: 'the builder (pid 41233) is gone', waitedMs: 4000 },
      },
    );
    expect(exitCode).toBe(null);
    expect(acquires).toBe(2);
    expect(calls.order.includes('buildIos')).toBeTruthy();
    expect(calls.order.includes('releaseBuildLock')).toBeTruthy();
    expect(parseFirst(logs).waitedForBuild).toBeNull();
    expect(/FAILED without an artifact|RETRY:/.test(stderr)).toBe(!released);
  });

  test('losing the takeover race waits for the new holder and installs its artifact', async () => {
    reserve();
    let acquires = 0;
    let waits = 0;
    const waited = '/cache/ios/key/Fixture.app';
    const { exitCode, calls, logs, stderr } = await run(
      { json: true },
      {
        acquireBuildLock: () => heldBy(++acquires === 1 ? 41233 : 51234),
        waitForBuild: async () =>
          ++waits === 1
            ? { builderFailed: 'the builder (pid 41233) is gone', waitedMs: 10 }
            : { hit: waited, waitedMs: 2000 },
      },
    );
    expect(exitCode).toBe(null);
    expect(acquires).toBe(2);
    expect(waits).toBe(2);
    expect(calls.order).not.toContain('buildIos');
    expect(calls.order).not.toContain('storeBuild');
    expect(calls.order).not.toContain('releaseBuildLock');
    expect(calls.args.installIosApp.appPath).toBe(waited);
    expect(parseFirst(logs).waitedForBuild).toEqual({ pid: 51234, ms: 2000 });
    expect(logs).toHaveLength(1);
    expect(stderr).not.toMatch(/RETRY:|building here/);
  });

  test('a failed replacement builder allows another takeover only after acquiring the lock', async () => {
    reserve();
    let acquires = 0;
    let waits = 0;
    const { exitCode, calls, stderr } = await run(
      {},
      {
        acquireBuildLock: () =>
          ++acquires < 3
            ? heldBy(acquires === 1 ? 41233 : 51234)
            : { acquired: true, path: '/lock', lock: { pid: process.pid } },
        waitForBuild: async () => {
          waits++;
          return { builderFailed: 'the build lock was released without an artifact', waitedMs: 10 };
        },
      },
    );
    expect(exitCode).toBe(null);
    expect(acquires).toBe(3);
    expect(waits).toBe(2);
    expect(calls.order.filter((call) => call === 'buildIos')).toHaveLength(1);
    expect(calls.order.filter((call) => call === 'releaseBuildLock')).toHaveLength(1);
    expect(stderr).toMatch(/RETRY:.*pid 51234/);
  });

  test('replacement builders share one wait deadline including lock acquisition time', async () => {
    reserve();
    let clock = 0;
    let acquires = 0;
    const ceilings: (number | undefined)[] = [];
    const { exitCode, calls, logs, errs } = await run(
      { json: true },
      {
        now: () => clock,
        acquireBuildLock: () => {
          if (++acquires === 3) clock += 60000;
          return heldBy(41233 + acquires);
        },
        waitForBuild: async ({ ceilingMs }) => {
          ceilings.push(ceilingMs);
          clock += ceilings.length === 1 ? 60 * 60000 : 29 * 60000;
          return { builderFailed: 'the builder is gone', waitedMs: 0 };
        },
      },
    );
    expect(exitCode).toBe(1);
    expect(acquires).toBe(3);
    expect(ceilings).toEqual([90 * 60000, 30 * 60000]);
    expect(calls.order).not.toContain('buildIos');
    expect(calls.order).not.toContain('releaseBuildLock');
    expect(parseFirst(logs).code).toBe('STIM_BUILD_WAIT_TIMEOUT');
    expect(errs.join('\n')).toMatch(/41236/);
    expect(logs).toHaveLength(1);
  });

  test('a FAILED build releases the lock', async () => {
    reserve();
    const { exitCode, calls } = await run(
      {},
      {
        buildIos: async () => makeIosBuildFailure({ code: 'STIM_BUILD_FAILED', durationMs: 90000, diagnostics: [] }),
      },
    );
    expect(exitCode).toBe(1);
    expect(calls.order.includes('releaseBuildLock')).toBeTruthy();
  });

  test('a build that THROWS releases the lock on the way out', async () => {
    reserve();
    const released: { handle?: { lock?: { pid?: number | null } } | null } = {};
    await expect(() =>
      run(
        {},
        {
          buildIos: async () => {
            throw new Error('xcodebuild exploded');
          },
          releaseBuildLock: (handle) => {
            released.handle = handle;
            return true;
          },
        },
      ),
    ).rejects.toThrow(/xcodebuild exploded/);
    expect(released.handle).toBeTruthy();
    assert(released.handle?.lock);
    expect(released.handle.lock.pid).toBe(process.pid);
  });

  test('a prebuild or pod failure releases the lock too', async () => {
    reserve();
    const { exitCode, calls } = await run(
      {},
      {
        detectIsExpo: () => true,
        planPrebuild: () => 'generate',
        runPrebuild: async () => ({ failed: true, code: 'STIM_PREBUILD_FAILED', reason: 'no' }),
      },
    );
    expect(exitCode).toBe(1);
    expect(!calls.order.includes('buildIos')).toBeTruthy();
    expect(calls.order.includes('releaseBuildLock')).toBeTruthy();
  });

  test('a wait that hits its ceiling is a refusal with a code, not a crash', async () => {
    reserve();
    const { exitCode, errs, logs, calls } = await run(
      { json: true },
      {
        acquireBuildLock: () => heldBy(),
        waitForBuild: async () => {
          throw makeError('Waited 90m ... The lock is /home/build-locks/ios-key.lock', {
            code: 'STIM_BUILD_WAIT_TIMEOUT',
            lockPath: '/home/build-locks/ios-key.lock',
          });
        },
      },
    );
    expect(exitCode).toBe(1);
    expect(!calls.order.includes('buildIos')).toBeTruthy();
    expect(errs.join('\n')).toMatch(/STIM_BUILD_WAIT_TIMEOUT/);
    expect(parseFirst(logs).code).toBe('STIM_BUILD_WAIT_TIMEOUT');
  });

  test('a lock that cannot be created is a note, and the build proceeds', async () => {
    reserve();
    const { exitCode, calls, errs } = await run(
      {},
      {
        acquireBuildLock: () => {
          throw new Error('EROFS: read-only file system');
        },
      },
    );
    expect(exitCode).toBe(null);
    expect(calls.order.includes('buildIos')).toBeTruthy();
    expect(errs.join('\n')).toMatch(/read-only file system/);
  });
});

describe('the cache entry a run installs', () => {
  test('the active record names it while the app installs, before the run records its build', async () => {
    reserve();
    let installing: string | undefined;
    await run(
      {},
      {
        installIosApp: async () => {
          installing = parseActiveBuild(readWorkspaceState(root)?.[ACTIVE_BUILD_KEY])?.cacheKey;
          return { ok: true };
        },
      },
    );
    const recorded = readWorkspaceState(root)?.lastBuild?.cacheKey;
    expect(recorded).toEqual(expect.any(String));
    expect(installing).toBe(recorded);
  });
});

describe('pods', () => {
  test("status reports the first lookup's miss as provisional while pods install, and the final miss at compile", async () => {
    reserve();
    const seen: Array<{ phase?: string; provisional?: boolean; kind?: string; outcome?: string } | null> = [];
    const active = () => {
      const record = parseActiveBuild(readWorkspaceState(root)?.[ACTIVE_BUILD_KEY]);
      return record
        ? {
            phase: record.phase,
            provisional: record.missProvisional === true,
            kind: record.missReason?.kind,
            outcome: record.outcome,
          }
        : null;
    };
    await run(
      {},
      {
        readPodState: () => ({ hasPodfile: true, lockText: 'PODS: A', manifestText: 'PODS: B' }),
        runPodInstall: async () => {
          seen.push(active());
          return { ok: true, durationMs: 1 };
        },
        buildIos: async () => {
          seen.push(active());
          return makeIosBuildSuccess({ appPath: '/x.app', bundleId: 'b', durationMs: 1, scheme: 'F' });
        },
      },
    );
    expect(seen[0]).toMatchObject({ phase: 'pods', provisional: true, kind: 'no-baseline', outcome: 'cold' });
    expect(seen[1]).toMatchObject({ phase: 'compile', provisional: false, kind: 'no-baseline' });
  });

  test('a hit on the lookup after pods replaces the provisional miss', async () => {
    reserve();
    const seen: unknown[] = [];
    const active = () => {
      const record = parseActiveBuild(readWorkspaceState(root)?.[ACTIVE_BUILD_KEY]);
      return {
        provisional: record?.missProvisional === true,
        miss: record?.missReason?.kind,
        outcome: record?.outcome,
      };
    };
    let installed = false;
    await run(
      {},
      {
        readPodState: () => ({ hasPodfile: true, lockText: 'PODS: A', manifestText: 'PODS: B' }),
        runPodInstall: async () => {
          seen.push(active());
          installed = true;
          return { ok: true, durationMs: 1 };
        },
        fingerprint: async () => iosFingerprint(installed ? 'b'.repeat(64) : FINGERPRINT),
        resolveBuild: () => (installed ? '/cache/Fixture.app' : null),
        installIosApp: async () => {
          seen.push(active());
          return { ok: true };
        },
      },
    );
    expect(seen[0]).toEqual({ provisional: true, miss: 'no-baseline', outcome: 'cold' });
    expect(seen[1]).toEqual({ provisional: false, miss: undefined, outcome: 'hit' });
  });

  test('a run with nothing to prebuild or install never reports a provisional miss', async () => {
    reserve();
    const seen: boolean[] = [];
    await run(
      {},
      {
        buildIos: async () => {
          const record = parseActiveBuild(readWorkspaceState(root)?.[ACTIVE_BUILD_KEY]);
          seen.push(record?.missProvisional === true);
          return makeIosBuildSuccess({ appPath: '/x.app', bundleId: 'b', durationMs: 1, scheme: 'F' });
        },
      },
    );
    expect(seen).toEqual([false]);
  });

  test('a sandbox that does not match the lock is installed before the build', async () => {
    reserve();
    const { calls, errs } = await run(
      {},
      {
        readPodState: () => ({ hasPodfile: true, lockText: 'PODS: A', manifestText: 'PODS: B' }),
      },
    );
    expect(calls.order.includes('runPodInstall')).toBeTruthy();
    expect(calls.order.indexOf('runPodInstall') < calls.order.indexOf('buildIos')).toBeTruthy();
    expect(errs.join('\n')).toMatch(/^  pods {8}.*differ -> installed with `pod install` \(18s\)/m);
  });

  test('the pods phase names the bundler command and prints the engine notes', async () => {
    reserve();
    const { errs } = await run(
      {},
      {
        readPodState: () => ({ hasPodfile: true, lockText: 'PODS: A', manifestText: 'PODS: B' }),
        runPodInstall: async () => ({
          ok: true,
          durationMs: 18000,
          command: 'bundle exec pod install',
          notes: ['`bundle` is not on PATH'],
        }),
      },
    );
    const stderr = errs.join('\n');
    expect(stderr).toMatch(/^  pods {8}.*-> installed with `bundle exec pod install` \(18s\)/m);
    expect(stderr).toMatch(/^  pods {8}`bundle` is not on PATH/m);
  });

  test('a Podfile whose pods have never been installed is installed too', async () => {
    reserve();
    const { calls } = await run(
      {},
      {
        readPodState: () => ({ hasPodfile: true, lockText: null, manifestText: null }),
      },
    );
    expect(calls.order.includes('runPodInstall')).toBeTruthy();
  });

  test('autolinked native modules that changed since a cache hit or the last pod install are installed, and only then (#7076)', async () => {
    reserve();
    const autolinked = (rn: string): LooseDeps => ({
      fingerprint: async () =>
        iosFingerprint(FINGERPRINT, {
          inputs: [
            { name: 'autolinking:expo', kind: 'autolinking', hash: 'e'.repeat(64) },
            { name: 'autolinking:rn', kind: 'autolinking', hash: rn.repeat(64) },
          ],
        }),
      readPodState: () => ({ hasPodfile: true, lockText: 'PODS: A', manifestText: 'PODS: A' }),
    });
    const hit = async (rn: string) => {
      const { calls } = await run(
        {},
        { ...autolinked(rn), resolveBuild: () => join(tmpHome, 'build-cache', 'ios', 'k', 'Fixture.app') },
      );
      expect(calls.order).not.toContain('buildIos');
      expect(calls.order).not.toContain('runPodInstall');
    };
    await hit('a');
    expect((await run({}, autolinked('a'))).calls.order).not.toContain('runPodInstall');
    await hit('b');
    const added = await run({}, autolinked('b'));
    expect(added.calls.order.indexOf('runPodInstall')).toBeGreaterThan(-1);
    expect(added.calls.order.indexOf('runPodInstall')).toBeLessThan(added.calls.order.indexOf('buildIos'));
    expect(added.stderr).toMatch(
      /^ {2}pods +autolinked native modules changed since the last pod install -> installed/m,
    );
    expect((await run({}, autolinked('b'))).calls.order).not.toContain('runPodInstall');
  });

  test('pods installed after a prebuild record the autolinking rows the prebuild left (#7076)', async () => {
    reserve();
    let rows = 'a';
    const withPrebuild = (plan: 'regenerate' | 'none'): LooseDeps => ({
      fingerprint: async () =>
        iosFingerprint(FINGERPRINT, {
          inputs: [{ name: 'autolinking:rn', kind: 'autolinking', hash: rows.repeat(64) }],
        }),
      readPodState: () => ({ hasPodfile: true, lockText: 'PODS: A', manifestText: 'PODS: A' }),
      planPrebuild: () => plan,
      runPrebuild: async () => {
        rows = 'b';
        return { ok: true, durationMs: 1 };
      },
    });
    expect((await run({}, withPrebuild('regenerate'))).calls.order).toContain('runPodInstall');
    expect((await run({}, withPrebuild('none'))).calls.order).not.toContain('runPodInstall');
  });

  test('a machine without Xcode leaves pod install to the Mac that builds', async () => {
    reserve();
    const { calls, errs } = await run(
      {},
      {
        readPodState: () => ({ hasPodfile: true, lockText: null, manifestText: null }),
        iosToolchain: async () => ({
          stimBuild: 'fixture',
          compat: 2,
          arch: 'arm64',
          xcode: null,
          simulatorSdk: null,
          cocoapods: null,
        }),
      },
    );
    expect(calls.order).not.toContain('runPodInstall');
    expect(errs.join('\n')).toMatch(/^ {2}pods +.*no Xcode here; the Mac that builds runs pod install/m);
  });

  test('a project with no CocoaPods at all is skipped silently', async () => {
    reserve();
    const { calls, errs } = await run(
      {},
      {
        readPodState: () => ({ hasPodfile: false, lockText: null, manifestText: null }),
      },
    );
    expect(!calls.order.includes('runPodInstall')).toBeTruthy();
    expect(!/^pods/m.test(errs.join('\n'))).toBeTruthy();
  });

  test('a failed pod install stops the run with STIM_DEPS_FAILED', async () => {
    reserve();
    const { errs, exitCode, calls } = await run(
      {},
      {
        readPodState: () => ({ hasPodfile: true, lockText: 'A', manifestText: 'B' }),
        runPodInstall: async () => ({
          failed: true,
          code: 'STIM_DEPS_FAILED',
          reason: '`pod install` failed (exit code 1).',
          diagnosticLines: ['[!] CocoaPods could not find compatible versions'],
          lastLines: ['[!] CocoaPods could not find compatible versions'],
        }),
      },
    );
    expect(exitCode).toBe(1);
    expect(!calls.order.includes('buildIos')).toBeTruthy();
    expect(errs.join('\n')).toMatch(/STIM_DEPS_FAILED/);
    expect(errs.join('\n')).toMatch(/could not find compatible versions/);
    expect(errs.join('\n')).toContain('stim logs --source build');
    expect(errs.join('\n')).not.toContain('build-ios.ndjson');
    expect(buildRecords().some((record) => record.level === 'error' && record.event === 'pod_install_failed')).toBe(
      true,
    );
  });
});

describe('failure output', () => {
  test('a failed build prints the extracted diagnostics and the log path, never the transcript', async () => {
    reserve();
    const compilationCache = { status: 'reported' as const, hits: 1394, cacheableTasks: 1520, hitRatePercent: 91.7 };
    const { errs, logs, exitCode } = await run(
      { json: true },
      {
        buildIos: async () =>
          makeIosBuildFailure({
            code: 'STIM_BUILD_FAILED',
            durationMs: 161000,
            truncated: 3,
            exitCode: 65,
            compilationCache,
            diagnostics: [
              { file: '/w/ios/AppDelegate.mm', line: 12, column: 4, message: "use of undeclared identifier 'foo'" },
              {
                message: 'The sandbox is not in sync with the Podfile.lock',
                remedy: 'Run `pod install` in ios/ and build again.',
              },
            ],
            tail: ['** BUILD FAILED **'],
          }),
      },
    );
    expect(exitCode).toBe(1);
    expect(logs.length).toBe(1);
    const payload = parseFirst(logs);
    expect(payload.code).toBe('STIM_BUILD_FAILED');
    expect(payload.compilationCache).toEqual(compilationCache);
    expect(errs).toContain(phaseLine('cache', 'compilation cache 1394/1520 hits (91.7%)'));
    expect(payload.message).toMatch(/xcodebuild` failed/);
    expect(payload.message).toMatch(/exit code 65/);
    expect(payload.remedy).toBeTruthy();
    expect(payload.remedy).toMatch(/pod install/);
    const text = errs.join('\n');
    expect(text).toMatch(/^  build {7}FAILED after 2m41s/m);
    expect(text).toMatch(/AppDelegate\.mm:12:4: use of undeclared identifier 'foo'/);
    expect(text).toMatch(/The sandbox is not in sync/);
    expect(text).toMatch(/and 3 more diagnostics in the log/);
    expect(text).toMatch(new RegExp(`^  log {9}${buildLogFile(root).replace(/[/\\^$*+?.()|[\]{}]/g, '\\$&')}`, 'm'));
    expect(text).toMatch(/^  failed {6}STIM_BUILD_FAILED/m);
  });

  test('--json puts one parseable {code, message, remedy} line on stdout when the gate refuses', async () => {
    const { logs, exitCode } = await run({ json: true });
    expect(exitCode).toBe(1);
    expect(logs.length).toBe(1);
    const payload = parseFirst(logs);
    expect(payload.code).toBe('STIM_METRO_TIMEOUT');
    expect(payload).not.toHaveProperty('compilationCache');
    expect(payload.remedy).toBeTruthy();
  });

  test('without --json a failure still writes nothing to stdout', async () => {
    const { logs, exitCode } = await run({});
    expect(exitCode).toBe(1);
    expect(logs).toEqual([]);
  });

  test('a failed rebuild keeps the bundle id an earlier run recorded when the project cannot name it', async () => {
    upsertProject(root, { metroPort: 8082, bundleId: 'com.example.app' });
    const { exitCode } = await run(
      { json: true },
      { detectBundleId: () => null, buildIos: async () => makeIosBuildFailure({ code: 'STIM_BUILD_FAILED' }) },
    );
    expect(exitCode).toBe(1);
    expect(getProject(root)?.bundleId).toBe('com.example.app');
  });

  test('a build with no recognizable diagnostic falls back to the transcript tail', async () => {
    reserve();
    const { errs } = await run(
      {},
      {
        buildIos: async () =>
          makeIosBuildFailure({
            code: 'STIM_BUILD_FAILED',
            durationMs: 1000,
            truncated: 0,
            diagnostics: [],
            tail: ['xcodebuild: error: something inscrutable'],
          }),
      },
    );
    expect(errs.join('\n')).toMatch(/no recognizable diagnostic/);
    expect(errs.join('\n')).toMatch(/something inscrutable/);
  });

  test('a failed build writes a Contract-4 record with the error code and its first diagnostic', async () => {
    reserve();
    const diagnostic = { file: 'ios/App/AppDelegate.swift', line: 71, column: 24, message: 'cannot convert value' };
    await run(
      {},
      {
        buildIos: async () =>
          makeIosBuildFailure({
            code: 'STIM_BUILD_FAILED',
            durationMs: 5000,
            diagnostics: [{ ...diagnostic, remedy: 'Fix the Swift error.' }],
            tail: [],
          }),
      },
    );
    const stateAfterFail = readWorkspaceState(root);
    assert(stateAfterFail?.lastBuild);
    const { lastBuild } = stateAfterFail;
    expect(lastBuild.status).toBe('failed');
    expect(lastBuild.errorCode).toBe('STIM_BUILD_FAILED');
    expect(lastBuild.diagnostics).toEqual([diagnostic]);
    expect(lastBuild.platform).toBe('ios');
    expect(lastBuild.fingerprint).toBe(FINGERPRINT);
    expect(lastBuild.cacheHit).toBe(false);
    expect(lastBuild.startedAt).toBeTruthy();
    expect(await errorRecords()).toEqual([]);
  });

  test('a device that will not boot is refused at install, after the build has been stored', async () => {
    reserve();
    const { errs, exitCode, calls } = await run(
      {},
      {
        ensureBooted: async () => ({ failed: true, reason: 'Simulator BF2A no longer exists.' }),
      },
    );
    expect(exitCode).toBe(1);
    expect(calls.order.includes('buildIos')).toBeTruthy();
    expect(!calls.order.includes('installIosApp')).toBeTruthy();
    expect(errs.join('\n')).toMatch(/no longer exists/);
    expect(errs.join('\n')).toMatch(/STIM_NO_DEVICE/);
    const state = readWorkspaceState(root);
    expect(readLastBuilds(state).ios).toMatchObject({
      status: 'failed',
      errorCode: 'STIM_NO_DEVICE',
      fingerprint: FINGERPRINT,
      cacheHit: false,
    });
    expect(readBuildHistory(state).ios?.[0]).toMatchObject({ result: 'failed', errorCode: 'STIM_NO_DEVICE' });
    expect(await errorRecords()).toMatchObject([{ level: 'error', code: 'STIM_NO_DEVICE', phase: 'device' }]);
  });

  test('a build that completes and then throws is recorded as failed with the error code', async () => {
    reserve();
    await expect(
      run(
        {},
        {
          installIosApp: () => {
            throw Object.assign(new Error('fixture install crash'), { code: 'STIM_FIXTURE_CRASH' });
          },
        },
      ),
    ).rejects.toThrow('fixture install crash');
    const state = readWorkspaceState(root);
    expect(readLastBuilds(state).ios).toMatchObject({ status: 'failed', errorCode: 'STIM_FIXTURE_CRASH' });
    expect(readBuildHistory(state).ios?.[0]).toMatchObject({ result: 'failed', errorCode: 'STIM_FIXTURE_CRASH' });
    expect(await errorRecords()).toMatchObject([{ level: 'error', code: 'STIM_FIXTURE_CRASH' }]);
  });

  test.each([false, true])('a failed install preserves completed cache statistics (json: %s)', async (json) => {
    reserve();
    const compilationCache = { status: 'reported' as const, hits: 1394, cacheableTasks: 1520, hitRatePercent: 91.7 };
    const { errs, logs, exitCode } = await run(
      { json },
      {
        buildIos: async () =>
          makeIosBuildSuccess({
            appPath: join(root, 'build', 'Fixture.app'),
            bundleId: 'com.example.app',
            compilationCache,
          }),
        installIosApp: () => ({ failed: true, code: 'STIM_INSTALL_FAILED', reason: 'simctl install failed' }),
      },
    );
    expect(exitCode).toBe(1);
    expect(errs.join('\n')).toMatch(/STIM_INSTALL_FAILED/);
    const stateAfterInstall = readWorkspaceState(root);
    assert(stateAfterInstall?.lastBuild);
    expect(stateAfterInstall.lastBuild.errorCode).toBe('STIM_INSTALL_FAILED');
    expect(errs).toContain(phaseLine('cache', 'compilation cache 1394/1520 hits (91.7%)'));
    expect(logs).toHaveLength(json ? 1 : 0);
    expect(json ? parseFirst(logs).compilationCache : undefined).toEqual(json ? compilationCache : undefined);
  });
});

describe('success output', () => {
  test('the phase lines stream on stderr and the final stdout block has complete agent facts', async () => {
    reserve();
    const compilationCache = { status: 'reported' as const, hits: 1394, cacheableTasks: 1520, hitRatePercent: 91.7 };
    const { logs, errs, exitCode } = await run(
      {},
      {
        buildIos: async () =>
          makeIosBuildSuccess({
            appPath: join(root, 'build', 'Fixture.app'),
            bundleId: 'com.example.app',
            durationMs: 161000,
            compilationCache,
          }),
      },
    );
    expect(exitCode).toBe(null);
    expect(logs.length).toBe(1);
    expect(logs[0]).toMatch(/^OK: com\.example\.app on stim-fixture \(BF2A\.\.\), Metro port 8082/);
    expect(logs[0]).toContain(phaseLine('device', `stim-fixture (${UDID})`));
    expect(logs[0]).toContain(phaseLine('app', 'com.example.app'));
    expect(logs[0]).toContain(phaseLine('metro', 'running on port 8082'));
    expect(logs[0]).toContain(phaseLine('cache', 'built'));
    expect(errs.filter((line) => line.includes('compilation cache'))).toEqual([
      phaseLine('cache', 'compilation cache 1394/1520 hits (91.7%)'),
    ]);
    expect(logs[0]).not.toContain('compilation cache');
    expect(readBuildLedger().at(-1)).toMatchObject({ compilerCache: { kind: 'xcode', hits: 1394, total: 1520 } });
    expect(logs[0]).toContain(phaseLine('logs', workspaceLogsDir(root)));
    const text = errs.join('\n');
    expect(text).toMatch(/^  device {6}stim-fixture \(BF2A\.\.\) booted \(\d+ms\)$/m);
    expect(text).toMatch(/^  fingerprint a3f9b1\.\. miss \(\d+ms\)$/m);
    expect(text).toMatch(/^  build {7}compiling Debug with xcodebuild$/m);
    expect(text).toMatch(/^  build {7}ok \(2m41s\)$/m);
    expect(text).toMatch(/^  install {5}Fixture\.app -> stim-fixture \(BF2A\.\.\) \(\d+ms\)$/m);
    expect(text).toMatch(/^  launch {6}com\.example\.app \(\d+ms\)$/m);
  });

  test('--json emits exactly one line of facts on stdout', async () => {
    reserve();
    const { logs, appPath } = await run({ json: true });
    expect(logs.length).toBe(1);
    const facts = parseFirst(logs);
    expect(facts.platform).toBe('ios');
    expect(facts.udid).toBe(UDID);
    expect(facts.deviceName).toBe('stim-fixture');
    expect(facts.fingerprint).toBe(FINGERPRINT);
    expect(facts.cacheKey).toMatch(new RegExp(`^${FINGERPRINT}-debug-sim-arm64$`));
    expect(facts.cacheHit).toBe(false);
    expect(facts.compilationCache).toEqual({
      status: 'unavailable',
      hits: null,
      cacheableTasks: null,
      hitRatePercent: null,
    });
    expect(facts.appPath).toBe(appPath);
    expect(facts.bundleId).toBe('com.example.app');
    expect(facts.launched).toBe(true);
    expect(facts.metroPort).toBe(8082);
    expect(facts.logs).toEqual({ dir: workspaceLogsDir(root) });
    expect(typeof facts.durationMs).toBe('number');
  });

  test('the launch is recorded in the build log as a marker, so `logs --errors` can bound the window', async () => {
    reserve();
    await run({});
    const marker = buildRecords().find((r) => r.marker);
    expect(marker).toBeTruthy();
    assert(marker);
    expect(marker.src).toBe('build');
    expect(marker.event).toBe('launch_attempt');
    expect(marker.msg).toMatch(/launching com\.example\.app on BF2A/);
  });
});

describe('Contract 6: the dev-client scheme', () => {
  test('is passed when the app config has one and the dev client is installed', async () => {
    reserve();
    writeFileSync(join(root, 'app.json'), JSON.stringify({ expo: { scheme: 'fixture' } }));
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'fixture',
        dependencies: { expo: '52.0.0', 'expo-dev-client': '5.0.0' },
      }),
    );
    const { calls } = await run({}, { devClientScheme });
    expect(calls.args.launchIosApp.devClientScheme).toBe('fixture');
  });

  test('is undefined when the app config has no scheme: a plain launch plus RCT_jsLocation works everywhere', async () => {
    reserve();
    writeFileSync(join(root, 'app.json'), JSON.stringify({ expo: { name: 'fixture' } }));
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'fixture',
        dependencies: { expo: '52.0.0', 'expo-dev-client': '5.0.0' },
      }),
    );
    const { calls } = await run({}, { devClientScheme });
    expect(calls.args.launchIosApp.devClientScheme).toBe(undefined);
  });

  test('is undefined without expo-dev-client, whose launcher is what answers the deep link', async () => {
    reserve();
    writeFileSync(join(root, 'app.json'), JSON.stringify({ expo: { scheme: 'fixture' } }));
    const { calls } = await run({}, { devClientScheme });
    expect(calls.args.launchIosApp.devClientScheme).toBe(undefined);
  });
});

async function spawnFakeCollector(title: string | null): Promise<ChildProcess> {
  const rename = title ? `process.title = ${JSON.stringify(title)};` : '';
  const child = spawn(
    process.execPath,
    ['-e', `${rename} process.stdout.write('ready'); setInterval(() => {}, 1000);`],
    {
      stdio: ['ignore', 'pipe', 'ignore'],
    },
  );
  await once(child.stdout!, 'data');
  return child;
}

function collectorExits(child: ChildProcess, timeoutMs = 5_000): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

describe('the collector', () => {
  function collectorHarness({
    state = null,
    killImpl = null,
    verify = () => ({ status: 'ours' as const }),
  }: {
    state?: WorkspaceState | null;
    killImpl?: ((pid: number, signal: NodeJS.Signals) => void) | null;
    verify?: NonNullable<ReplaceCollectorArgs['verify']>;
  } = {}) {
    if (state) writeWorkspaceState(root, state);
    const starts: unknown[] = [];
    const kills: { pid: number; signal: NodeJS.Signals }[] = [];
    const notes: string[] = [];
    const opts: ReplaceCollectorArgs = {
      root,
      udid: UDID,
      bundleId: 'com.example.app',
      appName: 'FixtureDev',
      startStream: async (spec) => {
        starts.push(spec);
        return { streamId: 'stream-1' };
      },
      kill: (pid, signal) => {
        kills.push({ pid, signal });
        if (killImpl) killImpl(pid, signal);
        return true;
      },
      alive: () => false,
      verify,
      waitMs: 0,
      note: (line) => notes.push(line),
    };
    return { starts, kills, notes, opts };
  }

  test('a previous collector proven ours is SIGTERMed and replaced, not duplicated', async () => {
    const h = collectorHarness({ state: { collectors: { ios: { pid: 999, startedAt: 'T' } } } });
    const result = await replaceCollector(h.opts);
    expect(h.kills).toEqual([{ pid: 999, signal: 'SIGTERM' }]);
    expect(result.killed).toBe(999);
    expect(h.starts.length).toBe(1);
    expect(result.streamId).toBe('stream-1');
  });

  test('a previous collector that is already gone (ESRCH) is not an error', async () => {
    const h = collectorHarness({
      state: { collectors: { ios: { pid: 999 } } },
      killImpl: () => {
        throw makeError('kill ESRCH', { code: 'ESRCH' });
      },
    });
    const result = await replaceCollector(h.opts);
    expect(result.killed).toBe(null);
    expect(h.starts.length).toBe(1);
  });

  test('a previous collector proven gone is left alone, never signalled, and not noted', async () => {
    const h = collectorHarness({
      state: { collectors: { ios: { pid: 999 } } },
      verify: () => ({ status: 'gone' }),
    });
    const result = await replaceCollector(h.opts);
    expect(h.kills).toEqual([]);
    expect(result.killed).toBe(null);
    expect(h.notes).toEqual([]);
    expect(h.starts.length).toBe(1);
    expect(result.streamId).toBe('stream-1');
  });

  test('a failed stream start reports a warning and has no stream ID', async () => {
    const h = collectorHarness();
    h.opts.startStream = async () => ({ error: 'EAGAIN' });
    const result = await replaceCollector(h.opts);
    expect(result.streamId).toBeNull();
    expect(h.notes.join('\n')).toContain('EAGAIN');
  });

  test('a previous collector that cannot be proven ours is retained and blocks replacement', async () => {
    const h = collectorHarness({
      state: { collectors: { ios: { pid: 999 } } },
      verify: () => ({ status: 'unverified', reason: "pid 999 does not run this workspace's ios log collector" }),
    });
    const result = await replaceCollector(h.opts);
    expect(h.kills).toEqual([]);
    expect(result.killed).toBe(null);
    expect(h.notes.length).toBe(1);
    expect(h.notes[0]).toMatch(/pid 999/);
    expect(h.notes[0]).toMatch(/cannot be verified/);
    expect(h.starts.length).toBe(0);
    expect(result.error).toMatch(/stim stop/);
  });

  test('the default ownership check is wired through: a live process with a persisted identity is signalled', async () => {
    const child = await spawnFakeCollector(collectorProcessTitle('ios', root));
    try {
      const h = collectorHarness({
        state: {
          collectors: { ios: { pid: child.pid, startedAt: 'T', processToken: captureProcessToken(child.pid!) } },
        },
      });
      h.opts.verify = undefined;
      const result = await replaceCollector(h.opts);
      expect(h.kills).toEqual([{ pid: child.pid, signal: 'SIGTERM' }]);
      expect(result.killed).toBe(child.pid);
    } finally {
      child.kill('SIGKILL');
      await collectorExits(child);
    }
  }, 20_000);

  test('the default ownership check is wired through: a live process that cannot be proven is left running and noted', async () => {
    const child = await spawnFakeCollector(null);
    try {
      const h = collectorHarness({ state: { collectors: { ios: { pid: child.pid, startedAt: 'T' } } } });
      h.opts.verify = undefined;
      h.opts.alive = () => true;
      const result = await replaceCollector(h.opts);
      expect(h.kills).toEqual([]);
      expect(result.killed).toBe(null);
      expect(h.notes.length).toBe(1);
      expect(h.notes[0]).toMatch(/cannot be verified/);
    } finally {
      child.kill('SIGKILL');
      await collectorExits(child);
    }
  }, 20_000);

  test('the command hands it the app name derived from the .app basename', async () => {
    reserve();
    const { calls } = await run(
      {},
      {
        buildIos: async () =>
          makeIosBuildSuccess({
            appPath: '/tmp/dd/Build/Products/Debug-iphonesimulator/FixtureDev.app',
            bundleId: 'com.example.app',
            durationMs: 1000,
          }),
      },
    );
    expect(calls.args.replaceCollector.appName).toBe('FixtureDev');
    expect(calls.args.replaceCollector.bundleId).toBe('com.example.app');
    expect(calls.args.replaceCollector.udid).toBe(UDID);
    expect(calls.order.indexOf('replaceCollector')).toBeLessThan(calls.order.indexOf('launchIosApp'));
  });

  test('the command hands the collector CFBundleExecutable, so the log predicate can anchor to it', async () => {
    reserve();
    let seenAppPath: unknown;
    const { calls, stderr } = await run(
      {},
      {
        buildIos: async () =>
          makeIosBuildSuccess({
            appPath: '/tmp/dd/Build/Products/Debug-iphonesimulator/FixtureDev.app',
            bundleId: 'com.example.app',
            durationMs: 1000,
          }),
        readBundleExecutable: (path) => {
          seenAppPath = path;
          return 'Fixture';
        },
      },
    );
    expect(seenAppPath).toBe('/tmp/dd/Build/Products/Debug-iphonesimulator/FixtureDev.app');
    expect(calls.args.replaceCollector.appExecutable).toBe('Fixture');
    expect(calls.args.replaceCollector.appName).toBe('FixtureDev');
    expect(stderr).not.toMatch(/Could not read CFBundleExecutable/);
  });

  test('a missing CFBundleExecutable leaves the collector to fall back to the .app basename', async () => {
    reserve();
    const { calls, stderr } = await run(
      {},
      {
        buildIos: async () =>
          makeIosBuildSuccess({
            appPath: '/tmp/dd/Build/Products/Debug-iphonesimulator/FixtureDev.app',
            bundleId: 'com.example.app',
            durationMs: 1000,
          }),
      },
    );
    expect(calls.args.replaceCollector.appExecutable).toBe(null);
    expect(stderr).toMatch(/Could not read CFBundleExecutable/);
    expect(stderr).toMatch(/FixtureDev\.app/);
  });
});

describe('Contract 4: the state file', () => {
  test('lastBuild is MERGED beside the supervisor and the collectors, never over them', async () => {
    reserve();
    writeWorkspaceState(root, {
      supervisor: { pid: 4242, port: 8082, mode: 'bare-inproc' },
      collectors: { android: { pid: 111 } },
    });
    await run({});
    const state = JSON.parse(readFileSync(workspaceStateFile(root), 'utf-8'));
    expect(state.supervisor).toEqual({ pid: 4242, port: 8082, mode: 'bare-inproc' });
    expect(state.collectors).toEqual({ android: { pid: 111 } });
    expect(state.lastBuild.status).toBe('ok');
    expect(state.lastIosBuild).toEqual(state.lastBuild);
    expect(state.lastBuild.cacheKey).toBe(`${FINGERPRINT}-debug-sim-arm64`);
    expect(state.lastBuild.bundleId).toBe('com.example.app');
    expect(!('errorCode' in state.lastBuild)).toBeTruthy();
  });

  test('writeLastBuild survives a workspace it cannot write', () => {
    const record = lastBuildRecord({ startedAt: 'T', status: 'ok' });
    const written = writeLastBuild(root, record, {
      record: () => {
        throw new Error('EROFS');
      },
    });
    expect(written).toBe(record);
  });
});

describe('formatting', () => {
  test('the app name comes from the .app basename, not the bundle id', () => {
    expect(appNameFromPath('/a/b/MyAppDev.app')).toBe('MyAppDev');
    expect(appNameFromPath('/a/b/My App.app')).toBe('My App');
    expect(appNameFromPath(null)).toBe(null);
    expect(appNameFromPath('')).toBe(null);
  });
});

describe('podAction', () => {
  test('stale means install, and carries the reason to print', () => {
    expect(podAction({ hasPodfile: true }, { stale: true, reason: 'they differ' })).toEqual({
      install: true,
      reason: 'they differ',
    });
  });

  test('no pods AND a Podfile is a fresh checkout: install', () => {
    expect(podAction({ hasPodfile: true }, { noPods: true, stale: false }).install).toBe(true);
  });

  test('no pods and no Podfile is a project without CocoaPods: skip', () => {
    expect(podAction({ hasPodfile: false }, { noPods: true, stale: false })).toEqual({ install: false });
  });

  test('in sync is a skip', () => {
    expect(podAction({ hasPodfile: true }, { stale: false })).toEqual({ install: false });
  });
});

describe('devClientScheme', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function project(app: unknown, pkg?: unknown) {
    const dir = mkdtempSync(join(tmpdir(), 'stim-scheme-'));
    dirs.push(dir);
    if (app) writeFileSync(join(dir, 'app.json'), JSON.stringify(app));
    writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg || { name: 'x' }));
    return dir;
  }

  const withDevClient = { name: 'x', dependencies: { 'expo-dev-client': '5.0.0' } };

  test('takes the first of an array of schemes', () => {
    expect(devClientScheme(project({ expo: { scheme: ['myapp', 'other'] } }, withDevClient))).toBe('myapp');
  });

  test('is undefined when there is no app.json at all', () => {
    expect(devClientScheme(project(null, withDevClient))).toBe(undefined);
  });

  test.skipIf(process.platform === 'win32')(
    "prefers the built app's Info.plist over app.json (plutil argv; skipped on win32)",
    () => {
      const dir = project({ expo: { scheme: 'from-app-json' } }, withDevClient);
      const exec = makeExecutor({
        runFile: (cmd, args) => {
          expect(cmd).toBe('plutil');
          expect(args?.slice(0, 4)).toEqual(['-convert', 'json', '-o', '-']);
          expect(args?.[4]).toMatch(/Fixture\.app\/Info\.plist$/);
          return JSON.stringify({ CFBundleURLTypes: [{ CFBundleURLSchemes: ['io.tlon.groups'] }] });
        },
      });
      expect(devClientScheme(dir, '/b/Fixture.app', { exec })).toBe('io.tlon.groups');
    },
  );

  test("reads the scheme from the bundle's binary Info.plist where plutil does not exist", () => {
    const dir = project(null, withDevClient);
    const app = join(dir, 'Fixture.app');
    mkdirSync(app);
    writeFileSync(
      join(app, 'Info.plist'),
      Buffer.from(
        'YnBsaXN0MDDYAQIDBAUGBwgJCgsMDRgtMF8QEkNGQnVuZGxlSWRlbnRpZmllcl8QGE5TQ2FtZXJhVXNhZ2VEZXNjcmlwdGlvbl8Q' +
          'EkxTUmVxdWlyZXNJUGhvbmVPU18QE0NGQnVuZGxlRGlzcGxheU5hbWVfEBBDRkJ1bmRsZVVSTFR5cGVzXxAbTFNBcHBsaWNhdGlv' +
          'blF1ZXJpZXNTY2hlbWVzXlVJRGV2aWNlRmFtaWx5XFJDVE1ldHJvUG9ydF8QD2NvbS5leGFtcGxlLmFwcG8QHQBVAHMAZQBzACAA' +
          'dABoAGUAIABjAGEAbQBlAHIAYQAgIBMAIABmAG8AcgAgAHAAaABvAHQAbwBzAC4JaABDAGEAZgDpACAAQQBwAHCjDhIV0Q8QXxAS' +
          'Q0ZCdW5kbGVVUkxTY2hlbWVzohEJV2V4YW1wbGXRExRfEBBDRkJ1bmRsZVR5cGVSb2xlVkVkaXRvctEPFqEXW2V4cCtleGFtcGxl' +
          'rxAUGRobHB0eHyAhIiMkJSYnKCkqKyxScTBScTFScTJScTNScTRScTVScTZScTdScThScTlTcTEwU3ExMVNxMTJTcTEzU3ExNFNx' +
          'MTVTcTE2U3ExN1NxMThTcTE5oi4vEAEQAhEfkgAIABkALgBJAF4AdACHAKUAtADBANMBEAERASIBJgEpAT4BQQFJAUwBXwFmAWkB' +
          'awF3AY4BkQGUAZcBmgGdAaABowGmAakBrAGwAbQBuAG8AcABxAHIAcwB0AHUAdcB2QHbAAAAAAAAAgEAAAAAAAAAMQAAAAAAAAAA' +
          'AAAAAAAAAd4=',
        'base64',
      ),
    );
    const exec = makeExecutor({
      runFile: () => {
        throw Object.assign(new Error('spawnSync plutil ENOENT'), { code: 'ENOENT' });
      },
    });
    expect(devClientScheme(dir, app, { exec })).toBe('exp+example');
  });

  test('falls back to app.json when the bundle cannot be read', () => {
    const dir = project({ expo: { scheme: 'from-app-json' } }, withDevClient);
    const exec = makeExecutor({
      runFile: () => {
        throw new Error('plutil: file does not exist');
      },
    });
    expect(devClientScheme(dir, '/b/Fixture.app', { exec })).toBe('from-app-json');
  });

  test('reads CFBundleURLTypes the way @expo/config-plugins does', () => {
    expect(
      schemesFromInfoPlist({
        CFBundleURLTypes: [
          { CFBundleURLSchemes: ['a'] },
          { CFBundleTypeRole: 'Editor' },
          { CFBundleURLSchemes: ['b', 'c'] },
        ],
      }),
    ).toEqual(['a', 'b', 'c']);
    expect(schemesFromInfoPlist({})).toEqual([]);
    expect(schemesFromInfoPlist(null)).toEqual([]);
  });

  test('approvableSchemes keeps app schemes and excludes system and third-party SDK schemes', () => {
    expect(
      approvableSchemes([
        ' stim ',
        'stim-dev',
        'exp+foo',
        '',
        null,
        'http',
        'HTTPS',
        'mailto',
        'tel',
        'sms',
        'itms',
        'itms-apps',
        'fb123456',
        'com.googleusercontent.apps.123',
        'msauth.app',
        'msauthv2',
        'twitterkit-app',
        'db-123abc',
        'spotify',
        'snapchat',
        'com.facebook.app',
      ]),
    ).toEqual(['stim', 'stim-dev', 'exp+foo']);
  });

  describe('pickDevClientScheme', () => {
    test("prefers exp+<slug>, as Expo's own CLI does", () => {
      expect(pickDevClientScheme(['longer-app-scheme', 'exp+my-app', 'exp+x'])).toBe('exp+my-app');
    });

    test('drops third-party callback schemes rather than deep-linking through them', () => {
      const real = [
        'th3rdwave',
        'fb555544564655381',
        'com.googleusercontent.apps.869857856617-96dju1hh2u2361k8o6becusfvq74tv80',
      ];
      expect(pickDevClientScheme(real)).toBe('th3rdwave');
    });

    test("otherwise the longest, which is Expo's uniqueness tie-break", () => {
      expect(pickDevClientScheme(['a', ' io.tlon.groups '])).toBe('io.tlon.groups');
      expect(pickDevClientScheme(['first', 'other'])).toBe('first');
      expect(pickDevClientScheme(['https', 'mailto'])).toBe(null);
      expect(pickDevClientScheme([])).toBe(null);
      expect(pickDevClientScheme(null)).toBe(null);
    });
  });
});

describe('iosFacts', () => {
  test('launched is three-valued: true, or the string "unverified"', () => {
    const base = {
      udid: UDID,
      fingerprint: 'abc',
      cacheKey: 'k',
      cacheHit: false,
      appPath: '/a.app',
      bundleId: 'com.x',
      metroPort: 8082,
      logsDir: '/l',
      durationMs: 1,
    };
    expect(iosFacts(base).launched).toBe(true);
    expect(iosFacts({ ...base, launched: 'unverified' }).launched).toBe('unverified');
  });

  test('is the shape an agent parses', () => {
    expect(
      iosFacts({
        root,
        udid: UDID,
        deviceName: 'stim-x',
        fingerprint: 'abc',
        cacheKey: 'abc-debug-sim',
        cacheHit: 'local',
        appPath: '/a/b.app',
        bundleId: 'com.x',
        metroPort: 8082,
        logsDir: '/w/.stim/logs',
        durationMs: 1234,
      }),
    ).toEqual({
      platform: 'ios',
      buildMachine: 'auto',
      udid: UDID,
      deviceName: 'stim-x',
      deviceType: null,
      runtime: null,
      fingerprint: 'abc',
      configuration: null,
      cacheKey: 'abc-debug-sim',
      cacheHit: 'local',
      cacheSkipped: false,
      compilationCache: { status: 'not-run', hits: null, cacheableTasks: null, hitRatePercent: null },
      waitedForBuild: null,
      appPath: '/a/b.app',
      bundleId: 'com.x',
      installSkipped: false,
      launched: true,
      metroPort: 8082,
      logs: { dir: '/w/.stim/logs' },
      agentDevice: { stateDir: workspaceAgentDeviceDir(root) },
      durationMs: 1234,
    });
  });

  test('waitedForBuild names the builder waited on and what the wait cost', () => {
    const facts = iosFacts({ udid: UDID, cacheHit: 'local', waitedForBuild: { pid: 41233, ms: 761000 } });
    expect(facts.cacheHit).toBe('local');
    expect(facts.waitedForBuild).toEqual({ pid: 41233, ms: 761000 });
  });

  test('cacheHit is a LEVEL, and an unknown value is a miss rather than a truthy string', () => {
    expect(iosFacts({ udid: UDID, cacheHit: 'remote' }).cacheHit).toBe('remote');
    expect(iosFacts({ udid: UDID, cacheHit: true }).cacheHit).toBe(false);
    expect(iosFacts({ udid: UDID, cacheHit: false }).cacheHit).toBe(false);
  });

  test('cacheSkipped separates "found nothing" from "was told not to look"', () => {
    expect(iosFacts({ udid: UDID, cacheHit: false }).cacheSkipped).toBe(false);
    expect(iosFacts({ udid: UDID, cacheHit: false, cacheSkipped: true }).cacheSkipped).toBe(true);
  });
});

describe('cacheDescription', () => {
  test('names the level the app came from, and the provider when it was the remote one', () => {
    expect(cacheDescription(false)).toBe('built');
    expect(cacheDescription('local')).toBe('from cache');
    expect(cacheDescription('remote', 'eas')).toBe('from eas');
    expect(cacheDescription('remote', null)).toBe('from the remote cache');
  });
});

test('ios fingerprints with platforms scoped to ios', async () => {
  reserve();
  const seen: { path: unknown; options?: { platform?: unknown } }[] = [];
  await run(
    {},
    {
      fingerprint: async (path, options) => {
        seen.push({ path, options });
        return iosFingerprint(FINGERPRINT);
      },
    },
  );
  expect(seen).toHaveLength(2);
  expect(seen.every((call) => call.path === root)).toBe(true);
  expect(seen.every((call) => call.options?.platform === 'ios')).toBe(true);
});

test('--json says so when a build failed with no recognizable diagnostic', async () => {
  reserve();
  const { logs, exitCode } = await run(
    { json: true },
    {
      buildIos: async () =>
        makeIosBuildFailure({
          code: 'STIM_BUILD_FAILED',
          durationMs: 1000,
          truncated: 0,
          exitCode: 70,
          diagnostics: [],
          tail: ['xcodebuild: error: something inscrutable'],
        }),
    },
  );
  expect(exitCode).toBe(1);
  const payload = parseFirst(logs);
  expect(payload.message).toMatch(/no recognizable diagnostic/);
  expect(payload.remedy).toMatch(/build-ios\.ndjson/);
});

describe('concurrency limits', () => {
  test('unset limits change nothing: no slot is taken, no capacity check refuses', async () => {
    reserve();
    let slotAcquired = 0;
    const { exitCode, calls } = await run(
      {},
      {
        getConcurrencyLimits: () => ({ maxBuilds: 0, maxDevices: 0 }),
        acquireBuildSlot: async () => {
          slotAcquired++;
          return { acquired: true };
        },
      },
    );
    expect(exitCode).toBe(null);
    expect(slotAcquired).toBe(0);
    expect(calls.order.includes('buildIos')).toBeTruthy();
  });

  test.each([[false], [true]])('maxDevices at capacity preserves STIM_AT_CAPACITY with json=%s', async (json) => {
    reserve();
    const capacity: { args?: CheckDeviceCapacityArgs } = {};
    const recordCapacityRefusal = vi.fn<typeof recordRefusal>();
    const { logs, errs, exitCode, calls } = await run(
      { json, wait: false },
      {
        recordCapacityRefusal,
        getConcurrencyLimits: () => ({ maxBuilds: 0, maxDevices: 2 }),
        checkDeviceCapacity: (args) => {
          capacity.args = args;
          return {
            code: 'STIM_AT_CAPACITY',
            message: 'at capacity',
            remedy: 'stop an environment (stim stop) or raise concurrency.maxDevices',
            max: 1,
          };
        },
      },
    );
    expect(exitCode).toBe(1);
    expect(logs.map((line) => JSON.parse(line))).toEqual(
      json
        ? [
            {
              code: 'STIM_AT_CAPACITY',
              message: 'at capacity',
              remedy: 'stop an environment (stim stop) or raise concurrency.maxDevices',
            },
          ]
        : [],
    );
    assert(capacity.args);
    expect(capacity.args.max).toBe(2);
    expect(recordCapacityRefusal).toHaveBeenCalledTimes(1);
    expect(recordCapacityRefusal).toHaveBeenCalledWith(
      { platform: 'ios', max: 1, workspace: workspaceId(root) },
      expect.any(Number),
    );
    expect(errs.join('\n')).toContain('at capacity');
    expect(errs.join('\n')).toContain('STIM_AT_CAPACITY');
    expect(errs.join('\n')).not.toContain('stats unavailable');
    expect(errs.join('\n')).toMatch(/stim stop/);
    expect(!calls.order.includes('ensureOwnedDevice')).toBeTruthy();
  });

  test('the capacity check and device setup share one simulator snapshot', async () => {
    reserve();
    let capacityArgs: CheckDeviceCapacityArgs | undefined;
    const { calls } = await run(
      { json: true, wait: false },
      {
        getConcurrencyLimits: () => ({ maxBuilds: 0, maxDevices: 2 }),
        checkDeviceCapacity: (args) => {
          capacityArgs = args;
          return null;
        },
      },
    );
    const ensured = calls.args.ensureOwnedDevice as { simSnapshot?: IosSimSnapshot } | undefined;
    assert(capacityArgs?.sims && ensured?.simSnapshot);
    const sim = { udid: 'U1', name: 'stim-x', state: 'Booted', runtime: 'r', deviceTypeIdentifier: 't' };
    vi.spyOn(ensured.simSnapshot, 'readAsync').mockResolvedValue([
      { ...sim, available: true },
      { ...sim, udid: 'U2', available: false },
    ]);
    expect((await (capacityArgs.sims as () => Promise<{ udid: string }[]>)()).map((entry) => entry.udid)).toEqual([
      'U1',
    ]);
  });

  test('a non-capacity device refusal is not recorded', async () => {
    reserve();
    const recordCapacityRefusal = vi.fn<typeof recordRefusal>();
    const { logs, exitCode } = await run(
      { json: true, wait: false },
      {
        recordCapacityRefusal,
        checkDeviceCapacity: () => ({
          code: 'STIM_CLAIM_UNAVAILABLE',
          message: 'owner unknown',
          remedy: 'inspect claim',
        }),
      },
    );
    expect(exitCode).toBe(1);
    expect(parseFirst(logs)).toMatchObject({ code: 'STIM_CLAIM_UNAVAILABLE', message: 'owner unknown' });
    expect(recordCapacityRefusal).not.toHaveBeenCalled();
  });

  test('a disk floor refusal stops before any device or build, with the cleanup phase shown while the ladder runs', async () => {
    reserve();
    const gate: { root?: string } = {};
    const { logs, exitCode, calls } = await run(
      { json: true },
      {
        diskFloorGate: async (args) => {
          gate.root = args.root;
          args.onReclaim?.('start');
          args.onReclaim?.('failed');
          expect(parseActiveBuild(readWorkspaceState(root)?.[ACTIVE_BUILD_KEY])?.phase).toBe('cleanup');
          return { refusal: { code: 'STIM_LOW_DISK', message: 'low', remedy: 'stim gc' } };
        },
      },
    );
    expect(exitCode).toBe(1);
    expect(gate.root).toBe(root);
    expect(parseFirst(logs)).toMatchObject({ code: 'STIM_LOW_DISK' });
    expect(sharedState.readNdjsonGenerations(join(tmpHome, 'logs', 'low-disk.ndjson'))).toEqual([
      {
        event: 'low_disk_refused',
        command: 'ios',
        code: 'STIM_LOW_DISK',
        ts: expect.any(Number),
        runId: expect.any(String),
      },
    ]);
    expect(calls.order.includes('ensureOwnedDevice')).toBe(false);
    expect(calls.order.includes('buildIos')).toBe(false);
  });

  test('the cleanup phase ends when the ladder completes and the run goes on', async () => {
    reserve();
    const { logs, exitCode } = await run(
      { json: true },
      {
        diskFloorGate: async (args) => {
          const interrupted = parseActiveBuild(readWorkspaceState(root)?.[ACTIVE_BUILD_KEY])?.phase;
          args.onReclaim?.('start');
          expect(parseActiveBuild(readWorkspaceState(root)?.[ACTIVE_BUILD_KEY])?.phase).toBe('cleanup');
          args.onReclaim?.('complete');
          expect(parseActiveBuild(readWorkspaceState(root)?.[ACTIVE_BUILD_KEY])?.phase).toBe(interrupted);
          return { refusal: null };
        },
      },
    );
    expect(exitCode).toBe(null);
    expect(parseFirst(logs)).toMatchObject({ bundleId: expect.any(String) });
    expect(existsSync(join(tmpHome, 'logs', 'low-disk.ndjson'))).toBe(false);
  });

  test('maxBuilds takes a slot AFTER the single-flight lock and releases it after the build', async () => {
    reserve();
    const seq: string[] = [];
    const slot: { args?: AcquireBuildSlotArgs } = {};
    const { exitCode } = await run(
      {},
      {
        getConcurrencyLimits: () => ({ maxBuilds: 2, maxDevices: 0 }),
        acquireBuildLock: () => {
          seq.push('lock');
          return { acquired: true, path: '/lock', lock: { pid: process.pid } };
        },
        releaseBuildLock: () => {
          seq.push('releaseLock');
          return true;
        },
        acquireBuildSlot: async (args) => {
          seq.push('slot');
          slot.args = args;
          return { acquired: true, path: '/slot', index: 0, slot: { pid: process.pid } };
        },
        releaseBuildSlot: () => {
          seq.push('releaseSlot');
          return true;
        },
        buildIos: async () => {
          seq.push('build');
          return makeIosBuildSuccess({
            appPath: join(root, 'build', 'Fixture.app'),
            bundleId: 'com.example.app',
            durationMs: 1000,
            scheme: 'Fixture',
          });
        },
      },
    );
    expect(exitCode).toBe(null);
    expect(seq).toEqual(['lock', 'slot', 'build', 'releaseLock', 'releaseSlot']);
    assert(slot.args);
    expect(slot.args.max).toBeUndefined();
    expect(slot.args.root).toBe(root);
  });

  test("a waiter that installs another workspace's artifact never consumes a slot", async () => {
    reserve();
    let slotAcquired = 0;
    let built = 0;
    const { exitCode } = await run(
      {},
      {
        getConcurrencyLimits: () => ({ maxBuilds: 2, maxDevices: 0 }),
        acquireBuildLock: () => ({ held: { pid: 41233, projectRoot: '/w/other', logFile: null } }),
        waitForBuild: async () => ({ hit: join(root, 'build', 'Fixture.app'), waitedMs: 5000 }),
        acquireBuildSlot: async () => {
          slotAcquired++;
          return { acquired: true };
        },
        buildIos: async () => {
          built++;
          return makeIosBuildSuccess({
            appPath: join(root, 'build', 'Fixture.app'),
            bundleId: 'com.example.app',
            durationMs: 1,
            scheme: 'F',
          });
        },
      },
    );
    expect(exitCode).toBe(null);
    expect(slotAcquired).toBe(0);
    expect(built).toBe(0);
  });

  test('a slot whose claim needs an identity this process cannot record refuses, and builds nothing', async () => {
    reserve();
    const { exitCode, errs, logs, calls } = await run(
      { json: true },
      {
        getConcurrencyLimits: () => ({ maxBuilds: 2, maxDevices: 0 }),
        acquireBuildSlot: async () => {
          throw new ClaimUnavailableError('NATIVE_UNAVAILABLE (no prebuilt binary for this platform)');
        },
      },
    );
    expect(exitCode).toBe(1);
    expect(calls.order).not.toContain('buildIos');
    expect(parseFirst(logs).code).toBe('STIM_CLAIM_UNAVAILABLE');
    expect(errs.join('\n')).not.toMatch(/building anyway/);
  });
});

describe('--remote', () => {
  test('the CLI parser accepts only an explicit proxy or eas backend', async () => {
    expect(await parseRemoteOption(['--remote', 'proxy'])).toBe('proxy');
    expect(await parseRemoteOption(['--remote', 'eas'])).toBe('eas');
    await expect(parseRemoteOption(['--remote'])).rejects.toThrow(/argument missing/i);
    expect(await parseRemoteOption(['--remote', 'mini'])).toBe('mini');
    expect(await parseRemoteOption(['--remote', 'auto'])).toBe('auto');
    await expect(parseRemoteOption(['--remote', 'bad name'])).rejects.toThrow(/remote Mac name/i);
  });

  function remoteStub(createdSessionId: string | null = 'drs_42') {
    const hits: string[] = [];
    const backends: unknown[] = [];
    return {
      hits,
      backends,
      deps: {
        resolveRemoteContext: (args: { backend?: unknown }) => {
          backends.push(args.backend);
          return {
            ctx: {
              root,
              label: 'fixture',
              sessionName: 'stim-fixture-abc123',
              backend: args.backend,
              easBin: '/bin/eas',
              agentDeviceBin: '/bin/agent-device',
            },
          };
        },
        ensureMetroReachable: async () => ({ ok: true as const }),
        detectProviders: () => [],
        remoteIosDeps: () => ({
          ctx: {
            root,
            label: 'fixture',
            sessionName: 'stim-fixture-abc123',
            backend: 'eas',
            easBin: '/bin/eas',
            agentDeviceBin: '/bin/agent-device',
          },
          checkDeviceCapacity: () => {
            hits.push('checkDeviceCapacity');
            return null;
          },
          ensureOwnedDevice: async () => {
            hits.push('ensureOwnedDevice');
            return { deviceName: 'EAS Simulator', owned: true, remote: true };
          },
          ensureBooted: async () => {
            hits.push('ensureBooted');
            return { ok: true, udid: 'drs_42' };
          },
          installIosApp: () => {
            hits.push('installIosApp');
            return { ok: true };
          },
          launchIosApp: () => {
            hits.push('launchIosApp');
            return { ok: true, mode: 'launch' };
          },
          createdSessionId: () => createdSessionId,
          webPreviewUrl: () => null,
          failureRemedy: () => 'EAS Simulator session drs_42 is still running; run `stim stop` to end it.',
        }),
      },
    };
  }

  test('cleanAppState installs on a remote simulator without cleaning it', async () => {
    const remote = remoteStub();
    reserve();
    const cleaned: string[] = [];
    const { exitCode } = await run(
      { remote: 'eas', cleanAppState: true },
      {
        ...remote.deps,
        clearOtherUserApps: () => {
          cleaned.push('sweep');
          return { listed: true, kept: true, removed: [], failed: [] };
        },
        resetIosKeychain: () => {
          cleaned.push('keychain');
        },
      },
    );
    expect(exitCode).toBeFalsy();
    expect(remote.hits).toEqual(['ensureOwnedDevice', 'ensureBooted', 'installIosApp', 'launchIosApp']);
    expect(cleaned).toEqual([]);
  });

  test('the device phases run against the remote implementation', async () => {
    const remote = remoteStub();
    reserve();
    const { calls, exitCode } = await run(
      { remote: 'eas' },
      {
        ...remote.deps,
        fingerprint: async () => {
          vi.advanceTimersByTime(1000);
          return iosFingerprint(FINGERPRINT);
        },
      },
    );
    expect(exitCode).toBeFalsy();
    const stats = sharedState.readStats().record;
    expect(stats?.machine.ios?.runs).toBe(1);
    expect(stats?.history).toBeUndefined();
    expect(readWorkspaceState(root)?.ios).toMatchObject({ devicePlacement: { decision: 'eas', machine: 'eas' } });
    expect(remote.hits).toEqual(['ensureOwnedDevice', 'ensureBooted', 'installIosApp', 'launchIosApp']);
    expect(remote.backends).toEqual(['eas']);
    expect(calls.order.includes('ensureOwnedDevice')).toBeFalsy();
    expect(calls.order.includes('installIosApp')).toBeFalsy();
  });

  test.each(['Release', 'Debug'])(
    'an EAS %s process launch reports unavailable verification without local diagnostics',
    async (configuration) => {
      const remote = remoteStub();
      const verifyReleaseLaunch = vi.fn<NonNullable<IosDeps['verifyReleaseLaunch']>>(async () => ({
        verified: false,
        reason: 'no-pid',
        waitedMs: 0,
      }));
      const { calls, errs, logs, exitCode } = await run(
        { remote: 'eas', configuration, json: true },
        {
          ...remote.deps,
          verifyReleaseLaunch,
          ...(configuration === 'Debug'
            ? { runtimePlan: iosProcessRuntime(async () => ({ ok: true, prepared: { metroPort: null } })) }
            : {}),
        },
      );
      expect(exitCode).toBe(null);
      expect(parseFirst(logs)).toMatchObject({ launched: 'unverified', metroPort: null });
      expect(remote.hits).toContain('launchIosApp');
      expect(verifyReleaseLaunch).not.toHaveBeenCalled();
      expect(calls.order).not.toContain('verifyIosDeviceReleaseLaunch');
      expect(errs.join('\n')).toContain('remote adapter launch accepted; process verification is unavailable');
      expect(errs.join('\n')).not.toMatch(/simctl launch reported|stim logs --source device/);
    },
  );

  test('auto on a full machine with remote.easFallback runs the same EAS Simulator path as --remote eas', async () => {
    const remote = remoteStub();
    reserve();
    const checkEasFallback = vi.fn<() => Promise<{ usable: true }>>(async () => ({ usable: true }));
    const { calls, exitCode } = await run(
      { remote: 'auto' },
      {
        ...remote.deps,
        resolveSettings: () => ({ remote: { easFallback: true } }),
        checkEasFallback,
        automaticDevicePlacement: (args) =>
          automaticDevicePlacement(args, {
            machines: () => [],
            peek: () => ({ count: 3, max: 3, queued: 0, localLive: false }),
            capacity: () => ({ cpus: 4, loadPerCore: 1, maxLoadPerCore: 2, builds: 0, maxBuilds: 3 }),
            memory: () => 'normal',
            budget: async () => null,
          }),
      },
    );
    expect(exitCode).toBeFalsy();
    expect(checkEasFallback).toHaveBeenCalledOnce();
    expect(remote.backends).toEqual(['eas']);
    expect(remote.hits).toEqual(['ensureOwnedDevice', 'ensureBooted', 'installIosApp', 'launchIosApp']);
    expect(calls.order.includes('ensureOwnedDevice')).toBeFalsy();
    expect(readWorkspaceState(root)?.ios).toMatchObject({ devicePlacement: { decision: 'eas', machine: 'eas' } });
  });

  test.each([false, true])('host-memory recovery is limited to local launch failures (remote=%s)', async (isRemote) => {
    reserve();
    const remote = remoteStub();
    const launchIosApp = () => ({ failed: true, code: 'STIM_LAUNCH_FAILED', reason: 'launch timed out' });
    const deps = isRemote
      ? { ...remote.deps, remoteIosDeps: () => ({ ...remote.deps.remoteIosDeps(), launchIosApp }) }
      : { launchIosApp };
    const { logs, exitCode } = await run({ json: true, ...(isRemote ? { remote: 'eas' } : {}) }, deps);
    expect(exitCode).toBe(1);
    const failure = parseFirst(logs);
    expect(failure.code).toBe('STIM_LAUNCH_FAILED');
    expect(failure.remedy.includes('host memory pressure')).toBe(!isRemote);
    expect(failure.remedy.includes('stim doctor --platform ios')).toBe(!isRemote);
    expect(failure.remedy.includes('xcrun simctl')).toBe(!isRemote);
    expect(failure.remedy.includes('`stim stop`')).toBe(isRemote);
  });

  test('a launch refused because the simulator system shell died names the reboot', async () => {
    reserve();
    const launchIosApp = () => ({
      failed: true,
      code: 'STIM_LAUNCH_FAILED',
      reason: 'simctl launch com.example.app failed: The system shell (SpringBoard:4242) probably crashed.',
    });
    const { logs, exitCode } = await run({ json: true }, { launchIosApp });
    expect(exitCode).toBe(1);
    const failure = parseFirst(logs);
    expect(failure.code).toBe('STIM_LAUNCH_FAILED');
    expect(failure.remedy).toMatch(/`stim stop`.*`stim ios`/);
    expect(failure.remedy).not.toContain('host memory pressure');
  });

  test('a remote install failure names the running session and how to end it', async () => {
    reserve();
    const remote = remoteStub();
    const installIosApp = () => ({ failed: true, code: 'STIM_INSTALL_FAILED', reason: 'agent-device install failed' });
    const deps = { ...remote.deps, remoteIosDeps: () => ({ ...remote.deps.remoteIosDeps(), installIosApp }) };
    const { logs, exitCode } = await run({ json: true, remote: 'eas' }, deps);
    expect(exitCode).toBe(1);
    const failure = parseFirst(logs);
    expect(failure.code).toBe('STIM_INSTALL_FAILED');
    expect(failure.remedy).toContain('drs_42');
    expect(failure.remedy).toContain('`stim stop`');
  });

  test.each([
    ['eas', true],
    ['eas', false],
    ['proxy', true],
    ['proxy', false],
  ] as const)(
    'a %s device boots in the device phase, only after its build succeeds (build ok=%s)',
    async (backend, buildOk) => {
      const remote = remoteStub();
      const stubbed = remote.deps.remoteIosDeps();
      let bootPhase: unknown = null;
      reserve();
      const buildIos = async () => {
        remote.hits.push('buildIos');
        return buildOk
          ? makeIosBuildSuccess({
              appPath: join(root, 'build', 'Fixture.app'),
              bundleId: 'com.example.app',
              durationMs: 1,
            })
          : makeIosBuildFailure({ code: 'STIM_BUILD_FAILED', durationMs: 1, diagnostics: [] });
      };
      const remoteIosDeps = () => ({
        ...stubbed,
        ctx: { ...stubbed.ctx, backend },
        ensureBooted: async () => {
          bootPhase = (readWorkspaceState(root)?.activeBuild as { phase?: unknown } | undefined)?.phase;
          return stubbed.ensureBooted();
        },
      });
      const { exitCode } = await run({ remote: backend }, { ...remote.deps, remoteIosDeps, buildIos });
      expect(Boolean(exitCode)).toBe(!buildOk);
      const afterPrepare = remote.hits.slice(remote.hits.indexOf('ensureOwnedDevice') + 1);
      expect(afterPrepare).toEqual(
        buildOk ? ['buildIos', 'ensureBooted', 'installIosApp', 'launchIosApp'] : ['buildIos'],
      );
      expect(bootPhase).toBe(buildOk ? 'device' : null);
    },
  );

  test.each([
    ['proxy', 'https://proxy.example', 'x86_64', 'x86-64'],
    ['eas', null, 'arm64', 'arm64'],
  ] as const)(
    'a %s build compiles and keys the remote host arch read once from /health',
    async (backend, baseUrl, arch, keyArch) => {
      const remote = remoteStub();
      const asked: unknown[] = [];
      reserve();
      const resolveRemoteContext = (args: { backend?: unknown }) => {
        const resolved = remote.deps.resolveRemoteContext(args);
        return { ctx: { ...resolved.ctx, existingDaemon: baseUrl ? { baseUrl, token: 't' } : null } };
      };
      const readRemoteSimulatorArch = async (daemon: { baseUrl: string } | null | undefined) => {
        asked.push(daemon?.baseUrl ?? null);
        return daemon ? arch : 'arm64';
      };
      const { calls, exitCode } = await run(
        { remote: backend },
        { ...remote.deps, resolveRemoteContext, readRemoteSimulatorArch, hostSimulatorArch: () => 'x86_64' },
      );
      expect(exitCode).toBeFalsy();
      expect(asked).toEqual([baseUrl]);
      expect(calls.args.buildIos).toMatchObject({ destination: 'generic/platform=iOS Simulator', arch });
      expect(calls.args.storeBuild.key).toBe(`${FINGERPRINT}-debug-sim-${keyArch}`);
    },
  );

  test('a remote Release build is single-arch too, and keys that arch', async () => {
    const remote = remoteStub();
    reserve();
    const resolveRemoteContext = (args: { backend?: unknown }) => {
      const resolved = remote.deps.resolveRemoteContext(args);
      return { ctx: { ...resolved.ctx, existingDaemon: { baseUrl: 'https://proxy.example', token: 't' } } };
    };
    const { calls } = await run(
      { remote: 'proxy', configuration: 'Release' },
      { ...remote.deps, resolveRemoteContext, readRemoteSimulatorArch: async () => 'arm64' },
    );
    expect(calls.args.buildIos).toMatchObject({ destination: 'generic/platform=iOS Simulator', arch: 'arm64' });
    expect(calls.args.storeBuild.key).toBe(`${FINGERPRINT}-release-sim-arm64`);
  });

  test('a local simulator build leaves ARCHS to Xcode and keys the host arch', async () => {
    reserve();
    const { calls } = await run({}, { hostSimulatorArch: () => 'x86_64' });
    expect(calls.args.buildIos).toMatchObject({ destination: null, arch: null });
    expect(calls.args.storeBuild.key).toBe(`${FINGERPRINT}-debug-sim-x86-64`);
  });

  test('a local Release simulator build passes the host arch to Xcode and keys it', async () => {
    reserve();
    const { calls } = await run({ configuration: 'Release' }, { hostSimulatorArch: () => 'x86_64' });
    expect(calls.args.buildIos).toMatchObject({ destination: null, arch: 'x86_64' });
    expect(calls.args.storeBuild.key).toBe(`${FINGERPRINT}-release-sim-x86-64`);
  });

  test('a remote start refused on the EAS project lock stops before install, with its notice and remedy', async () => {
    const remote = remoteStub();
    reserve();
    const ensureRemoteBootOwnedStub = async (args: { notice?: (line: string) => void }) => {
      args.notice?.('waiting for EAS remote start (pid 4242) to release the EAS project lock');
      return {
        failed: true,
        code: 'STIM_LOCK_TIMEOUT',
        reason:
          'EAS remote start (pid 4242) has held the EAS project lock for 40m00s; an EAS session start holds it for at most 39m00s.',
        remedy: 'If pid 4242 is stuck, stop it, then run the remote command again.',
      };
    };
    const { logs, stderr, exitCode } = await run(
      { json: true, remote: 'eas' },
      { ...remote.deps, ensureRemoteBootOwned: ensureRemoteBootOwnedStub },
    );
    expect(exitCode).toBe(1);
    expect(parseFirst(logs)).toMatchObject({
      code: 'STIM_LOCK_TIMEOUT',
      remedy: 'If pid 4242 is stuck, stop it, then run the remote command again.',
    });
    expect(stderr).toContain('waiting for EAS remote start (pid 4242) to release the EAS project lock');
    expect(remote.hits).not.toContain('installIosApp');
  });

  test('a new EAS session records when it was created, not when the run started', async () => {
    const remote = remoteStub();
    reserve();
    let clock = Date.parse('2026-09-25T14:51:27.000Z');
    const buildIos = async () => {
      clock += 8 * 60_000;
      return makeIosBuildSuccess({
        appPath: join(root, 'build', 'Fixture.app'),
        bundleId: 'com.example.app',
        durationMs: 1,
      });
    };
    const { exitCode } = await run({ remote: 'eas' }, { ...remote.deps, now: () => clock, buildIos });
    expect(exitCode).toBeFalsy();
    expect(readWorkspaceState(root)?.remoteDevice).toMatchObject({
      sessionId: 'drs_42',
      startedAt: '2026-09-25T14:59:27.000Z',
    });
  });

  test('a new EAS session records the model --device-type asked for', async () => {
    const remote = remoteStub();
    reserve();
    const { exitCode } = await run(
      { remote: 'eas', deviceType: 'iPhone 17 Pro' },
      {
        ...remote.deps,
        remoteIosDeps: () => {
          const deps = remote.deps.remoteIosDeps();
          return { ...deps, ctx: { ...deps.ctx, deviceType: 'iPhone 17 Pro' } };
        },
      },
    );
    expect(exitCode).toBeFalsy();
    expect(readWorkspaceState(root)?.remoteDevice).toMatchObject({ sessionId: 'drs_42', deviceType: 'iPhone 17 Pro' });
  });

  test('the build still happens locally -- only the device moved', async () => {
    const remote = remoteStub();
    reserve();
    const { calls } = await run({ remote: 'eas' }, remote.deps);
    expect(calls.order.includes('fingerprint')).toBeTruthy();
    expect(calls.order.includes('resolveBuild')).toBeTruthy();
    expect(calls.order.includes('buildIos')).toBeTruthy();
  });

  test('a remote session gets no simctl log collector; the timeline says where device logs live', async () => {
    const remote = remoteStub();
    reserve();
    const { calls, exitCode } = await run({ remote: 'eas' }, remote.deps);
    expect(exitCode).toBeFalsy();
    expect(calls.order.includes('replaceCollector')).toBe(false);
    const skipped = buildRecords().find((record) => record.event === 'collector_skipped');
    expect(skipped?.level).toBe('info');
    expect(skipped?.msg).toContain('remote session drs_42');
    expect(skipped?.msg).toContain('agent-device/EAS');
  });

  test('a reused EAS session keeps its original ownership timestamp', async () => {
    writeWorkspaceState(root, {
      remoteDevice: { platform: 'ios', sessionId: 'drs_old', startedAt: '2026-08-27T12:00:00.000Z' },
    });
    const remote = remoteStub(null);
    reserve();

    const { exitCode } = await run({ remote: 'eas' }, remote.deps);
    expect(exitCode).toBeNull();
    expect(readWorkspaceState(root)?.remoteDevice).toEqual({
      platform: 'ios',
      sessionId: 'drs_old',
      startedAt: '2026-08-27T12:00:00.000Z',
    });
  });

  test('the Metro gate still runs BEFORE the session is created', async () => {
    const remote = remoteStub();
    reserve();
    const { exitCode } = await run(
      { remote: 'eas' },
      { ...remote.deps, resolveProjectMetro: async () => ({ metro: null }) },
    );
    expect(exitCode).toBe(1);
    expect(remote.hits.includes('ensureOwnedDevice')).toBeFalsy();
    expect(remote.hits.includes('ensureBooted')).toBeFalsy();
  });

  test('a dead port starts the dev server for a remote device, before the reach step', async () => {
    const remote = remoteStub();
    reserve();
    const order: string[] = [];
    const { exitCode } = await run(
      { remote: 'eas' },
      {
        ...remote.deps,
        resolveProjectMetro: async () => ({ missing: true }),
        startDevServer: async (args) => {
          order.push(`start remote=${args.remote}`);
          return devServerStarted();
        },
        ensureMetroReachable: async () => {
          order.push('reach');
          return { ok: true as const };
        },
      },
    );
    expect(exitCode).toBeNull();
    expect(order).toEqual(['start remote=true', 'reach']);
  });

  test('an unusable remote setup refuses before any build work', async () => {
    const resolveEasDevelopmentBuild = vi.fn<NonNullable<IosDeps['resolveEasDevelopmentBuild']>>(async () => null);
    const { exitCode, calls, stderr } = await run(
      { remote: 'eas', easProfile: 'ios-simulator' },
      {
        detectIsExpo: () => true,
        resolveEasDevelopmentBuild,
        resolveRemoteContext: () => ({ failed: 'agent-device is not on PATH.', remedy: 'Install it.' }),
      },
    );
    expect(exitCode).toBe(1);
    expect(stderr).toContain('agent-device is not on PATH.');
    expect(resolveEasDevelopmentBuild).not.toHaveBeenCalled();
    expect(calls.order.includes('fingerprint')).toBeFalsy();
  });

  test('without the flag nothing remote is consulted', async () => {
    let asked = false;
    reserve();
    const { calls, exitCode } = await run(
      {},
      {
        resolveRemoteContext: () => {
          asked = true;
          return { failed: 'should not be called', remedy: '' };
        },
      },
    );
    expect(exitCode).toBeFalsy();
    expect(asked).toBe(false);
    expect(calls.order.includes('ensureOwnedDevice')).toBeTruthy();
  });

  test('the ios.remote setting does the same thing as the flag', async () => {
    const remote = remoteStub();
    reserve();
    const { exitCode } = await run({}, { ...remote.deps, resolveSettings: () => ({ ios: { remote: 'proxy' } }) });
    expect(exitCode).toBeFalsy();
    expect(remote.hits.includes('ensureBooted')).toBeTruthy();
    expect(remote.backends).toEqual(['proxy']);
  });

  test('a wrong-typed known setting is refused before any device work, with nothing on stdout', async () => {
    let asked = false;
    const { exitCode, stderr, logs } = await run(
      {},
      {
        resolveSettings: () => ({ ios: { configuration: {} } }),
        resolveRemoteContext: () => {
          asked = true;
          return { failed: 'x', remedy: '' };
        },
      },
    );
    expect(asked).toBe(false);
    expect(exitCode).toBe(1);
    expect(stderr).toContain('STIM_BAD_ARG');
    expect(stderr).toContain('Invalid ios.configuration setting {}. Expected a string.');
    expect(stderr).not.toContain('not read by Stim');
    expect(logs).toEqual([]);
  });

  test('an invalid ios.remote value is a structured refusal', async () => {
    let asked = false;
    const { exitCode, stderr } = await run(
      {},
      {
        resolveSettings: () => ({ ios: { remote: 'bad name' } }),
        resolveRemoteContext: () => {
          asked = true;
          return { failed: 'x', remedy: '' };
        },
      },
    );
    expect(asked).toBe(false);
    expect(exitCode).toBe(1);
    expect(stderr).toContain('STIM_BAD_ARG');
    expect(stderr).toContain('Invalid ios.remote setting');
  });

  test('the reach step gets the RESERVED port, and runs after the Metro gate', async () => {
    const remote = remoteStub();
    reserve(8092);
    let seenPort: unknown = null;
    const order: string[] = [];
    await run(
      { remote: 'eas' },
      {
        ...remote.deps,
        resolveProjectMetro: async () => {
          order.push('metroGate');
          return { metro: { pid: 1, leader: 1 } };
        },
        ensureMetroReachable: async (args: { metroPort: unknown }) => {
          order.push('reach');
          seenPort = args.metroPort;
          return { ok: true as const };
        },
      },
    );
    expect(seenPort).toBe(8092);
    expect(order).toEqual(['metroGate', 'reach']);
  });

  test('a remote build targets the simulator platform, not a udid', async () => {
    const remote = remoteStub();
    reserve();
    let seen = null as Record<string, unknown> | null;
    await run(
      { remote: 'eas' },
      {
        ...remote.deps,
        buildIos: async (args: Record<string, unknown>) => {
          seen = args;
          return makeIosBuildSuccess({
            appPath: join(root, 'build', 'Fixture.app'),
            bundleId: 'com.example.app',
            durationMs: 1,
          });
        },
      },
    );
    expect(seen?.destination).toBe('generic/platform=iOS Simulator');
  });

  test('a local build still targets its own device', async () => {
    reserve();
    let seen = null as Record<string, unknown> | null;
    await run(
      {},
      {
        buildIos: async (args: Record<string, unknown>) => {
          seen = args;
          return makeIosBuildSuccess({
            appPath: join(root, 'build', 'Fixture.app'),
            bundleId: 'com.example.app',
            durationMs: 1,
          });
        },
      },
    );
    expect(seen?.destination).toBeFalsy();
    expect(seen?.udid).toBe(UDID);
  });
});

test('a miss against a stored entry says what changed, logs fingerprint_diff and records missReason', async () => {
  reserve();
  writeWorkspaceState(root, {
    lastBuild: { platform: 'android', fingerprint: 'androidhash', cacheKey: 'android-key' },
    lastIosBuild: { platform: 'ios', fingerprint: 'oldhash', cacheKey: 'old-key' },
  });
  const entry = join(tmpHome, 'build-cache', 'ios', 'old-key');
  mkdirSync(entry, { recursive: true });
  writeFileSync(
    join(entry, 'inputs.json'),
    JSON.stringify({
      schema: FINGERPRINT_SCHEMA,
      hash: 'oldhash',
      inputs: [
        { name: 'ios/Podfile.lock', kind: 'file', hash: 'aa' },
        { name: 'config', kind: 'config', hash: 'bb' },
      ],
    }),
  );

  const { errs } = await run(
    {},
    {
      fingerprint: async () =>
        iosFingerprint(FINGERPRINT, {
          inputs: [
            { name: 'ios/Podfile.lock', kind: 'file', hash: 'a2' },
            { name: 'config', kind: 'config', hash: 'bb' },
          ],
        }),
    },
  );

  expect(errs).toContain(phaseLine('cache', 'miss: ios/Podfile.lock changed'));
  const state = readWorkspaceState(root) as { lastIosBuild?: { missReason?: unknown } } | null;
  expect(state?.lastIosBuild?.missReason).toEqual({
    kind: 'changed',
    summary: 'ios/Podfile.lock changed',
    changes: [{ source: 'ios/Podfile.lock', change: 'changed', category: 'native-dir' }],
    changeCount: 1,
    baseline: { fingerprint: 'oldhash', cacheKey: 'old-key', from: 'workspace' },
    rekeyedBy: [],
  });

  const record = buildRecords().find((r) => r.event === 'fingerprint_diff');
  assert(record, 'expected a fingerprint_diff record in the build log');
  expect(record.level).toBe('info');
  expect(record.src).toBe('build');
  expect(record.changed).toBe(1);
  expect(record.sources).toEqual(['ios/Podfile.lock']);
  expect(record.msg).toMatch(/oldhash -> a3f9b1c2d3e4f5/);
});

test('a miss with no prior entry says there was nothing to compare with', async () => {
  reserve();
  const { errs } = await run();
  expect(errs).toContain(phaseLine('cache', 'miss: no earlier build of this project in the cache to compare with'));
  expect(buildRecords().some((r) => r.event === 'fingerprint_diff')).toBe(false);
});

describe('explicit Xcode schemes', () => {
  const schemeDeps: LooseDeps = {
    discoverXcodeProject: () => ({ kind: 'workspace', flag: '-workspace', path: '/app/ios/App.xcworkspace' }),
    resolveScheme: (_project, options) => ({ scheme: options?.scheme, schemes: ['App', 'App Staging'] }),
  };

  test('ios.scheme selects the scheme without the flag, and the flag still overrides it', async () => {
    reserve();
    const settings = { ios: { scheme: 'App Staging' } };
    const flagged = await run({ scheme: 'App Staging', json: true }, schemeDeps);
    const fromSetting = await run({ json: true }, { ...schemeDeps, resolveSettings: () => settings });
    expect(fromSetting.calls.args.buildIos.scheme).toBe('App Staging');
    expect(fromSetting.calls.args.resolveBuild.key).toBe(flagged.calls.args.resolveBuild.key);
    const overridden = await run({ scheme: 'App', json: true }, { ...schemeDeps, resolveSettings: () => settings });
    expect(overridden.calls.args.buildIos.scheme).toBe('App');
  });

  test('stim ios --plan reports the cache key the run uses when only ios.scheme names the scheme', async () => {
    reserve();
    const deps = { ...schemeDeps, resolveSettings: () => ({ ios: { scheme: 'App Staging' } }) };
    const built = await run({ json: true }, deps);
    const planned = await run({ plan: true, json: true }, deps);
    expect(parseFirst(planned.logs).cacheKey).toBe(built.calls.args.resolveBuild.key);
  });

  test('explicit selection separates lookup, lock and storage keys and is not a dev-client URL scheme', async () => {
    reserve();
    const normal = await run({ json: true });
    const selected = await run({ scheme: 'App Staging', json: true }, schemeDeps);
    expect(selected.exitCode).toBeNull();
    const key = selected.calls.args.resolveBuild.key;
    expect(key).not.toBe(normal.calls.args.resolveBuild.key);
    expect(selected.calls.args.acquireBuildLock.key).toBe(key);
    expect(selected.calls.args.storeBuild.key).toBe(key);
    expect(selected.calls.args.buildIos.scheme).toBe('App Staging');
    expect(selected.calls.args.launchIosApp.devClientScheme).toBeUndefined();
    expect(parseFirst(selected.logs).scheme).toBe('App Staging');
    expect(selected.calls.order).not.toContain('loadProjectProvider');
  });

  test('for an Expo project, an unknown explicit scheme refuses before pod install or the native build', async () => {
    reserve();
    const result = await run(
      { scheme: 'unknown', json: true },
      {
        ...schemeDeps,
        detectIsExpo: () => true,
        resolveScheme: () => ({
          error: {
            code: 'STIM_NO_SCHEME',
            message: 'Available: App, App Staging',
            remedy: 'Choose --scheme from the available names.',
          },
        }),
      },
    );
    expect(result.exitCode).toBe(1);
    expect(parseFirst(result.logs).code).toBe('STIM_NO_SCHEME');
    expect(result.calls.order).toContain('ensureOwnedDevice');
    expect(result.calls.order).toContain('resolveBuild');
    expect(result.calls.order).not.toContain('runPodInstall');
    expect(result.calls.order).not.toContain('buildIos');
  });

  test('blank schemes refuse instead of silently selecting the default app', async () => {
    const result = await run({ scheme: '  ', json: true });
    expect(result.exitCode).toBe(1);
    expect(parseFirst(result.logs).code).toBe('STIM_BAD_ARG');
    expect(result.calls.order).not.toContain('buildIos');
  });

  test('for an Expo project, a matching explicit-scheme cache hit is installed without re-validating the scheme', async () => {
    reserve();
    let resolveSchemeCalls = 0;
    const result = await run(
      { scheme: 'App Staging', json: true },
      {
        ...schemeDeps,
        detectIsExpo: () => true,
        resolveScheme: () => {
          resolveSchemeCalls++;
          return { scheme: 'App Staging' };
        },
        resolveBuild: () => join(root, 'build', 'Fixture.app'),
      },
    );
    expect(result.exitCode).toBeNull();
    expect(parseFirst(result.logs)).toMatchObject({ scheme: 'App Staging', cacheHit: 'local' });
    expect(result.calls.order).not.toContain('buildIos');
    expect(resolveSchemeCalls).toBe(0);
  });

  const NO_SCHEME_ERROR = {
    error: {
      code: 'STIM_NO_SCHEME',
      message: 'No shared Xcode scheme named "App Staging". Available schemes: App.',
      remedy: 'Pass an exact available name with --scheme.',
    },
  } as const;
  const SCHEME_OK = { scheme: 'App Staging', schemes: ['App', 'App Staging'] } as const;

  test('a config change that adds the requested scheme only after regeneration is accepted, not refused early', async () => {
    reserve();
    // A stale ios/ already exists, so an unfixed pre-flight check (which does not bypass an existing
    // dir) would validate against it, before regeneration adds the requested scheme.
    mkdirSync(join(root, 'ios'), { recursive: true });
    let regenerated = false;
    const result = await run(
      { scheme: 'App Staging', json: true },
      {
        detectIsExpo: () => true,
        planPrebuild: () => 'regenerate',
        readPodState: () => ({ hasPodfile: false, lockText: null, manifestText: null }),
        runPrebuild: async () => {
          regenerated = true;
          return { ok: true, durationMs: 42000 };
        },
        discoverXcodeProject: () => ({ kind: 'workspace', flag: '-workspace', path: '/app/ios/App.xcworkspace' }),
        resolveScheme: () => (regenerated ? SCHEME_OK : NO_SCHEME_ERROR),
      },
    );
    expect(result.exitCode).toBeNull();
    expect(regenerated).toBe(true);
    expect(result.calls.args.buildIos.scheme).toBe('App Staging');
    expect(result.calls.order.indexOf('runPrebuild')).toBeLessThan(result.calls.order.indexOf('buildIos'));
  });

  test('a config change that removes the requested scheme by regeneration is refused, not accepted from the stale dir', async () => {
    reserve();
    mkdirSync(join(root, 'ios'), { recursive: true });
    let regenerated = false;
    const result = await run(
      { scheme: 'App Staging', json: true },
      {
        detectIsExpo: () => true,
        planPrebuild: () => 'regenerate',
        readPodState: () => ({ hasPodfile: false, lockText: null, manifestText: null }),
        runPrebuild: async () => {
          regenerated = true;
          return { ok: true, durationMs: 42000 };
        },
        discoverXcodeProject: () => ({ kind: 'workspace', flag: '-workspace', path: '/app/ios/App.xcworkspace' }),
        resolveScheme: () => (regenerated ? NO_SCHEME_ERROR : SCHEME_OK),
      },
    );
    expect(result.exitCode).toBe(1);
    expect(parseFirst(result.logs).code).toBe('STIM_NO_SCHEME');
    expect(regenerated).toBe(true);
    expect(result.calls.order).not.toContain('runPodInstall');
    expect(result.calls.order).not.toContain('buildIos');
  });
});

describe('scheme resolution', () => {
  test('a blank flag still reaches validation, and an EAS profile build takes only the flag', () => {
    expect(resolveSchemeSelection({}, { ios: { scheme: ' RNTester ' } })).toBe('RNTester');
    expect(resolveSchemeSelection({ scheme: '  ' }, { ios: { scheme: 'RNTester' } })).toBe('  ');
    expect(resolveSchemeSelection({ easProfile: 'development' }, { ios: { scheme: 'RNTester' } })).toBeUndefined();
    expect(resolveSchemeSelection({}, {})).toBeUndefined();
  });
});

describe('configuration resolution', () => {
  test('flag > setting > default', () => {
    expect(resolveConfiguration('Release', { ios: { configuration: 'Staging' } })).toBe('Release');
    expect(resolveConfiguration(null, { ios: { configuration: 'Release' } })).toBe('Release');
    expect(resolveConfiguration('  ', { ios: { configuration: 'Release' } })).toBe('Release');
    expect(resolveConfiguration(null, {})).toBe(null);
    expect(resolveConfiguration(null, null)).toBe(null);
  });

  test('iosConfigurationSetting reads ios.configuration and nothing shaped differently', () => {
    expect(iosConfigurationSetting({ ios: { configuration: ' Release ' } })).toBe('Release');
    expect(iosConfigurationSetting({ ios: { configuration: '' } })).toBe(null);
    expect(iosConfigurationSetting({ ios: [] })).toBe(null);
    expect(iosConfigurationSetting({})).toBe(null);
    expect(iosConfigurationSetting(null)).toBe(null);
  });

  test('a configuration React Native treats as Debug is the dev flow; everything else embeds its JS', () => {
    expect(isReleaseConfiguration('Release')).toBe(true);
    expect(isReleaseConfiguration('Staging')).toBe(true);
    expect(isReleaseConfiguration('Staging.debug')).toBe(true);
    expect(isReleaseConfiguration('Debug')).toBe(false);
    expect(isReleaseConfiguration('debug')).toBe(false);
    expect(isReleaseConfiguration('Dev.Debug')).toBe(false);
    expect(isReleaseConfiguration('Debug Staging')).toBe(false);
    expect(isReleaseConfiguration(null)).toBe(false);
    expect(isReleaseConfiguration('')).toBe(false);
  });
});

test('a runtime preparation refusal reaches the failure callback before device or artifact work', async () => {
  const error = {
    code: 'STIM_BAD_ARG',
    message: 'The selected runtime cannot prepare this endpoint.',
    remedy: 'Select an available endpoint.',
    lines: ['The requested endpoint is unavailable.'],
  };
  const { deps, calls } = harness({
    runtimePlan: iosProcessRuntime(async () => ({ ok: false, error })),
  });
  const onFailure = vi.fn<NonNullable<Parameters<typeof runIosOperation>[4]>>();
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const context = testContext({
      output: (stream, text) => {
        (stream === 'stdout' ? output : diagnostic)(text.replace(/\n$/, ''));
      },
    });
    expect(await runIosOperation(context, root, { json: true }, deps as IosDeps, onFailure)).toBe(null);
    expect(onFailure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(error));
    expect(output).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(output.mock.calls[0]?.[0]))).toMatchObject({
      code: error.code,
      message: error.message,
      remedy: error.remedy,
    });
    for (const operation of [
      'ensureOwnedDevice',
      'ensureBooted',
      'fingerprint',
      'buildIos',
      'installIosApp',
      'launchIosApp',
    ])
      expect(calls.order).not.toContain(operation);
  } finally {
    output.mockRestore();
    diagnostic.mockRestore();
  }
});

test('a process runtime preserves Debug compilation and cache identity without preparing Metro', async () => {
  const { exitCode, calls, logs } = await run(
    { configuration: 'Debug', json: true },
    { runtimePlan: iosProcessRuntime(async () => ({ ok: true, prepared: { metroPort: null } })) },
  );
  expect(exitCode).toBe(null);
  expect(calls.args.buildIos.configuration).toBe('Debug');
  expect(calls.args.resolveBuild.key).toBe(`${FINGERPRINT}-debug-sim-arm64`);
  expect(calls.args.launchIosApp.metroPort).toBe(null);
  expect(calls.args.launchIosApp.devClientScheme).toBeUndefined();
  expect(calls.order).not.toContain('startDevServer');
  expect(calls.order).not.toContain('resolveProjectMetro');
  expect(calls.order).not.toContain('warmMetro');
  expect(calls.order).not.toContain('verifyLaunch');
  expect(calls.order).toContain('verifyReleaseLaunch');
  expect(parseFirst(logs)).toMatchObject({ configuration: 'Debug', metroPort: null, launched: true });
});

describe('release skips Metro entirely', () => {
  test('an attributable native crash overrides a live release process probe', async () => {
    const read = vi
      .spyOn(crashDiagnostics, 'captureNativeCrashes')
      .mockResolvedValue([
        { src: 'device', level: 'fatal', event: 'native_crash', msg: 'App.swift:17: Fatal error: release failed' },
      ]);
    try {
      const { logs, errs, exitCode } = await run(
        { configuration: 'Release', json: true },
        {
          verifyReleaseLaunch: async () => ({ verified: true, waitedMs: 3000 }),
        },
      );
      expect(exitCode).toBe(1);
      expect(parseFirst(logs).code).toBe('STIM_LAUNCH_FAILED');
      expect(errs.join('\n')).toContain('FATAL: the app reported a native crash');
    } finally {
      read.mockRestore();
    }
  });
  test('no gate, no reservation needed, no port wiring, plain launch', async () => {
    const { exitCode, calls, errs } = await run({ configuration: 'Release' });
    expect(exitCode).toBe(null);
    expect(!calls.order.includes('resolveProjectMetro')).toBeTruthy();
    expect(errs.join('\n')).toMatch(/skipped \(Release: the JS bundle is embedded/);
    expect(calls.args.launchIosApp.metroPort).toBe(null);
    expect(calls.args.launchIosApp.devClientScheme).toBeUndefined();
    expect(!calls.order.includes('verifyLaunch')).toBeTruthy();
    expect(calls.order.includes('verifyReleaseLaunch')).toBeTruthy();
    expect(calls.order.includes('replaceCollector')).toBeTruthy();
  });

  test('the payload says metroPort null, configuration Release, launched true', async () => {
    const { logs } = await run({ configuration: 'Release', json: true });
    const facts = parseFirst(logs);
    expect(facts.platform).toBe('ios');
    expect(facts.configuration).toBe('Release');
    expect(facts.metroPort).toBe(null);
    expect(facts.launched).toBe(true);
    expect(facts.cacheKey).toBe(`${FINGERPRINT}-release-sim-arm64`);
  });

  test('a dead app process fails the readiness check with the device-log pointer', async () => {
    const { logs, errs, exitCode } = await run(
      { configuration: 'Release', json: true },
      {
        verifyReleaseLaunch: async () => ({ verified: false, reason: 'exited', waitedMs: 3000 }),
      },
    );
    expect(exitCode).toBe(1);
    expect(parseFirst(logs).code).toBe('STIM_LAUNCH_FAILED');
    expect(errs.join('\n')).toMatch(/process exited within/);
    expect(errs.join('\n')).toMatch(/stim logs --errors/);
    expect(errs.join('\n')).toContain('about a minute or longer');
  });

  test('the ios.configuration setting is the repo default, and the flag overrides it back to Debug', async () => {
    const settings = { ios: { configuration: 'Release' } };
    const first = await run({}, { resolveSettings: () => settings });
    expect(!first.calls.order.includes('resolveProjectMetro')).toBeTruthy();
    expect(first.calls.args.launchIosApp.metroPort).toBe(null);
    const second = await run({ configuration: 'Debug' }, { resolveSettings: () => settings });
    expect(second.calls.order).toContain('startDevServer');
  });
});

describe('a recorded build', () => {
  test('is refused before any build or install when no build was recorded', async () => {
    reserve();
    const { exitCode, calls, errs } = await run({ configuration: 'Release', recordedBuild: true });
    expect(exitCode).toBe(1);
    expect(errs.join('\n')).toMatch(/STIM_NO_RECORDED_BUILD/);
    for (const step of ['resolveBuild', 'buildIos', 'swapJsBundle', 'installIosApp'])
      expect(calls.order).not.toContain(step);
  });

  test('is installed as recorded, without a cache lookup, build or JS swap', async () => {
    reserve();
    const recorded = join(root, 'artifacts', 'ios-abc', 'Fixture.app');
    mkdirSync(recorded, { recursive: true });
    recordBuild(root, recordedBuildKey({ platform: 'ios', configuration: 'Release' }), {
      appPath: recorded,
      bundleId: 'dev.fixture.app',
    });
    const { exitCode, calls } = await run({ configuration: 'Release', recordedBuild: true });
    expect(exitCode).toBe(null);
    expect(calls.args.installIosApp.appPath).toBe(recorded);
    for (const step of ['resolveBuild', 'buildIos', 'swapJsBundle']) expect(calls.order).not.toContain(step);
  });

  test('that names its cache entry is recorded as a hit of that entry, not as a compile', async () => {
    reserve();
    const recorded = join(root, 'artifacts', 'ios-abc', 'Fixture.app');
    mkdirSync(recorded, { recursive: true });
    const cache = { fingerprint: 'f1', key: 'f1-debug-sim-arm64', hit: 'local' as const };
    const { exitCode, calls } = await run({
      recordedBuild: { appPath: recorded, bundleId: 'dev.fixture.app', builtAt: '', cache },
    });
    expect(exitCode).toBe(null);
    expect(calls.order).not.toContain('resolveBuild');
    expect(readLastBuilds(readWorkspaceState(root)).ios).toMatchObject({
      status: 'ok',
      cacheHit: 'local',
      cacheSkipped: false,
      fingerprint: 'f1',
    });
    expect(readWorkspaceLaunches(root).ios?.artifact).toEqual({
      configuration: 'Debug',
      fingerprint: 'f1',
      cacheKey: 'f1-debug-sim-arm64',
      cacheHit: 'local',
    });
  });

  test('bound to a simulator the slot no longer records, refuses with STIM_DEVICE_LOST and installs nothing', async () => {
    reserve();
    setDevice(root, 'ios', { deviceUdid: UDID, deviceName: 'stim-fixture', owned: true });
    const recorded = join(root, 'artifacts', 'ios-abc', 'Fixture.app');
    mkdirSync(recorded, { recursive: true });
    const cache = { fingerprint: 'f1', key: 'f1-debug-sim-arm64', hit: 'local' as const };
    const { exitCode, logs, calls } = await run(
      {
        json: true,
        recordedBuild: { appPath: recorded, bundleId: 'dev.fixture.app', builtAt: '', cache },
        expectedDevice: 'OTHER-UDID',
      },
      { ensureOwnedDevice },
    );
    expect(exitCode).toBe(1);
    expect(parseFirst(logs)).toMatchObject({ code: 'STIM_DEVICE_LOST', remedy: expect.stringContaining('stim ios') });
    for (const step of ['ensureBooted', 'installIosApp', 'launchIosApp']) expect(calls.order).not.toContain(step);
    expect(getProject(root)?.platforms?.ios).toMatchObject({ deviceUdid: UDID });
  });

  test.each(['process', 'embedded-js'] as const)(
    'an installed %s app on the owned simulator is launched without a build or an install',
    async (kind) => {
      reserve();
      const container = join(root, 'device', 'Fixture.app');
      mkdirSync(container, { recursive: true });
      const { exitCode, calls, logs } = await run(
        { json: true, installedApp: { appId: 'dev.fixture.app', kind } },
        { installedIosApp: async (_udid, bundleId) => (bundleId === 'dev.fixture.app' ? container : null) },
      );
      expect(exitCode).toBe(null);
      for (const step of ['resolveBuild', 'buildIos', 'installIosApp', 'startDevServer'])
        expect(calls.order).not.toContain(step);
      expect(calls.order).toContain('verifyReleaseLaunch');
      expect(parseFirst(logs)).toMatchObject({ bundleId: 'dev.fixture.app', metroPort: null, launched: true });
    },
  );

  test('an installed process app relaunches with the launch arguments the record held', async () => {
    reserve();
    const container = join(root, 'device', 'Fixture.app');
    mkdirSync(container, { recursive: true });
    const launchArguments = ['-DevServerURL', 'http://localhost:8081'];
    const { exitCode, calls } = await run(
      { json: true, installedApp: { appId: 'dev.fixture.app', kind: 'process', launchArguments } },
      { installedIosApp: async (_udid, bundleId) => (bundleId === 'dev.fixture.app' ? container : null) },
    );
    expect(exitCode).toBe(null);
    expect(calls.args.launchIosApp).toMatchObject({ bundleId: 'dev.fixture.app', launchArguments });
    expect(readWorkspaceLaunches(root).ios).toMatchObject({ runtime: 'process', launchArguments });
  });

  test('an installed process app whose recorded dev server does not answer relaunches unverified', async () => {
    reserve();
    const container = join(root, 'device', 'Fixture.app');
    mkdirSync(container, { recursive: true });
    const devServer = { port: 1, path: '/client.js' };
    const { exitCode, logs } = await run(
      { json: true, installedApp: { appId: 'dev.fixture.app', kind: 'process', devServer } },
      { installedIosApp: async (_udid, bundleId) => (bundleId === 'dev.fixture.app' ? container : null) },
    );
    expect(exitCode).toBe(null);
    expect(parseFirst(logs).launched).toBe('unverified');
    expect(readWorkspaceLaunches(root).ios).toMatchObject({ runtime: 'process', devServer });
  });

  test.each([true, false])(
    'installed-only revival preserves the last build and ledger, launch succeeds=%s',
    async (launches) => {
      reserve();
      const baseline = lastBuildRecord({
        startedAt: '2026-10-06T12:00:00Z',
        fingerprint: 'previous',
        cacheKey: 'previous-key',
        cacheHit: 'local',
        status: 'ok',
        appPath: join(root, 'build', 'Fixture.app'),
      });
      writeLastBuild(root, baseline);
      const previousState = readWorkspaceState(root);
      const previousLedger = readBuildLedger();
      expect(previousLedger).toHaveLength(1);
      const container = join(root, 'device', 'Fixture.app');
      mkdirSync(container, { recursive: true });
      const { exitCode, logs } = await run(
        { json: true, installedApp: { appId: 'dev.fixture.app', kind: 'embedded-js' } },
        {
          installedIosApp: async () => container,
          ...(launches
            ? {}
            : {
                launchIosApp: async () => ({
                  failed: true,
                  code: 'STIM_LAUNCH_FAILED',
                  reason: 'fixture launch failure',
                }),
              }),
        },
      );
      expect(exitCode).toBe(launches ? null : 1);
      expect(parseFirst(logs)).toMatchObject(launches ? { launched: true } : { code: 'STIM_LAUNCH_FAILED' });
      const state = readWorkspaceState(root);
      expect(state?.lastBuild).toEqual(previousState?.lastBuild);
      expect(state?.lastIosBuild).toEqual(previousState?.lastIosBuild);
      expect(readBuildHistory(state)).toEqual(readBuildHistory(previousState));
      expect(readBuildLedger()).toEqual(previousLedger);
    },
  );

  test('installed-only revival uses the owned simulator instead of installing a newly configured runtime', async () => {
    reserve();
    const container = join(root, 'device', 'Fixture.app');
    mkdirSync(container, { recursive: true });
    const ensureIosRuntime = vi.fn<NonNullable<IosDeps['ensureIosRuntime']>>();
    const { exitCode, calls } = await run(
      { json: true, installedApp: { appId: 'dev.fixture.app', kind: 'embedded-js' }, expectedDevice: UDID },
      {
        resolveSettings: () => ({ ios: { runtime: '99.0', autoInstallRuntime: true } }),
        installedIosApp: async () => container,
        ensureIosRuntime,
      },
    );
    expect(exitCode).toBe(null);
    expect(ensureIosRuntime).not.toHaveBeenCalled();
    expect(calls.args.ensureOwnedDevice).toMatchObject({ flags: { expectedDevice: UDID, runtime: null } });
  });

  test('no longer installed on the owned simulator is refused with STIM_NO_RECORDED_BUILD naming stim ios', async () => {
    reserve();
    const { exitCode, logs, calls } = await run(
      { json: true, installedApp: { appId: 'dev.fixture.app', kind: 'embedded-js' } },
      { installedIosApp: async () => null },
    );
    expect(exitCode).toBe(1);
    expect(parseFirst(logs)).toMatchObject({
      code: 'STIM_NO_RECORDED_BUILD',
      remedy: expect.stringContaining('`stim ios`'),
    });
    for (const step of ['resolveBuild', 'buildIos', 'installIosApp', 'launchIosApp'])
      expect(calls.order).not.toContain(step);
  });

  test('is refused when the selectors differ from the recorded build', async () => {
    reserve();
    const recorded = join(root, 'artifacts', 'ios-abc', 'Fixture.app');
    mkdirSync(recorded, { recursive: true });
    recordBuild(root, recordedBuildKey({ platform: 'ios', configuration: 'Debug' }), {
      appPath: recorded,
      bundleId: null,
    });
    const { exitCode, errs } = await run({ configuration: 'Release', recordedBuild: true });
    expect(exitCode).toBe(1);
    expect(errs.join('\n')).toMatch(/STIM_NO_RECORDED_BUILD/);
  });
});

describe('the release cache key and the JS swap', () => {
  test('the key differs from debug: -release-sim-arm64 vs -debug-sim-arm64', async () => {
    reserve();
    const debugRun = await run({});
    expect(debugRun.calls.args.resolveBuild.key).toBe(`${FINGERPRINT}-debug-sim-arm64`);
    const releaseRun = await run({ configuration: 'Release' });
    expect(releaseRun.calls.args.resolveBuild.key).toBe(`${FINGERPRINT}-release-sim-arm64`);
    expect(releaseRun.calls.args.storeBuild.platform).toBe('ios');
    expect((releaseRun.calls.args.storeBuild as { key?: unknown }).key).toBe(`${FINGERPRINT}-release-sim-arm64`);
  });

  test('a fresh release build passes the configuration to xcodebuild and needs no swap', async () => {
    const { calls } = await run({ configuration: 'Release' });
    expect(calls.args.buildIos.configuration).toBe('Release');
    expect(!calls.order.includes('swapJsBundle')).toBeTruthy();
  });

  test('a release cache hit swaps: cached app in, temp copy out, THAT copy installed', async () => {
    const cached = '/cache/ios/entry/Fixture.app';
    const { exitCode, calls, errs } = await run({ configuration: 'Release' }, { resolveBuild: () => cached });
    expect(exitCode).toBe(null);
    const order = calls.order;
    expect(order.indexOf('swapJsBundle')).toBeGreaterThan(order.indexOf('resolveBuild'));
    expect(order.indexOf('installIosApp')).toBeGreaterThan(order.indexOf('swapJsBundle'));
    expect(!order.includes('buildIos')).toBeTruthy();
    expect(!order.includes('runPodInstall')).toBeTruthy();
    expect(calls.args.swapJsBundle.cachedAppPath).toBe(cached);
    expect(calls.args.installIosApp.appPath).toBe(join(root, 'js-swap', 'Fixture.app'));
    expect(calls.args.readBundleId).toBe(join(root, 'js-swap', 'Fixture.app'));
    expect(errs.join('\n')).toMatch(/^  swap {8}/m);
  });

  test.each(['boot refusal', 'install refusal', 'install exception'])(
    'a prepared release copy is removed after %s',
    async (failure) => {
      const cached = join(root, 'cache', 'Fixture.app');
      const temporaryDir = join(root, 'prepared-release');
      const preparedApp = join(temporaryDir, 'Fixture.app');
      const atExit: { claims: number; copyExists: boolean }[] = [];
      mkdirSync(cached, { recursive: true });
      const result = run(
        { configuration: 'Release', json: true },
        {
          resolveBuild: () => cached,
          swapJsBundle: async () => {
            mkdirSync(preparedApp, { recursive: true });
            return { ok: true, appPath: preparedApp, tmpDir: temporaryDir, hermes: true, durationMs: 1 };
          },
          ensureBooted: async () => ({ ok: failure !== 'boot refusal', udid: UDID, reason: 'boot refused' }),
          installIosApp: () => {
            expect(existsSync(preparedApp)).toBe(true);
            if (failure === 'install exception') throw new Error('install threw');
            return { failed: true, code: 'STIM_INSTALL_FAILED', reason: 'install refused' };
          },
        },
        () =>
          atExit.push({
            claims: readClaimSet(join(workspaceDir(root), 'native-run.lock')).live.length,
            copyExists: existsSync(temporaryDir),
          }),
      );
      const outcome = await result.then(
        (completed) => ({
          error: null,
          exitCode: completed.exitCode,
          payloads: completed.logs.map((line) => JSON.parse(line)),
        }),
        (error: Error) => ({ error: error.message, exitCode: null, payloads: [] }),
      );
      expect(outcome.error).toBe(failure === 'install exception' ? 'install threw' : null);
      expect(outcome.exitCode).toBe(failure === 'install exception' ? null : 1);
      expect(outcome.payloads).toHaveLength(failure === 'install exception' ? 0 : 1);
      expect(outcome.payloads[0]?.code).toBe(
        failure === 'install exception'
          ? undefined
          : failure === 'boot refusal'
            ? 'STIM_NO_DEVICE'
            : 'STIM_INSTALL_FAILED',
      );
      expect(existsSync(temporaryDir)).toBe(false);
      expect(existsSync(cached)).toBe(true);
      expect(atExit).toEqual(failure === 'install exception' ? [] : [{ claims: 0, copyExists: false }]);
    },
  );

  test('a debug cache hit never swaps', async () => {
    reserve();
    const cached = '/cache/ios/entry/Fixture.app';
    const { calls } = await run({}, { resolveBuild: () => cached });
    expect(!calls.order.includes('swapJsBundle')).toBeTruthy();
    expect(calls.args.installIosApp.appPath).toBe(cached);
  });

  test('a swap failure falls back to a FULL build with a note -- stale JS is never installed', async () => {
    const cached = '/cache/ios/entry/Fixture.app';
    const { exitCode, calls, errs, logs, appPath } = await run(
      { configuration: 'Release', json: true },
      {
        resolveBuild: () => cached,
        swapJsBundle: async () => ({ failed: true, step: 'bundle', reason: 'expo export:embed failed (exit code 1)' }),
      },
    );
    expect(exitCode).toBe(null);
    expect(errs.join('\n')).toMatch(/^  swap {8}/m);
    expect(errs.join('\n')).toMatch(/building fresh instead/);
    expect(calls.order.includes('buildIos')).toBeTruthy();
    expect(calls.args.installIosApp.appPath).toBe(appPath);
    expect(parseFirst(logs).cacheHit).toBe(false);
  });
});

describe('the remote browser preview', () => {
  function previewStub(url: string | null) {
    return {
      resolveRemoteContext: () => ({
        ctx: {
          root,
          label: 'fixture',
          sessionName: 'stim-fixture-abc123',
          backend: 'eas',
          easBin: '/bin/eas',
          agentDeviceBin: '/bin/agent-device',
        },
      }),
      ensureMetroReachable: async () => ({ ok: true as const }),
      detectProviders: () => [],
      remoteIosDeps: () => ({
        ctx: {
          root,
          label: 'fixture',
          sessionName: 'stim-fixture-abc123',
          backend: 'eas',
          easBin: '/bin/eas',
          agentDeviceBin: '/bin/agent-device',
        },
        checkDeviceCapacity: () => null,
        ensureOwnedDevice: async () => ({ deviceName: 'EAS Simulator', owned: true, remote: true }),
        ensureBooted: async () => ({ ok: true, udid: 'drs_42' }),
        installIosApp: () => ({ ok: true }),
        launchIosApp: () => ({ ok: true, mode: 'launch' }),
        createdSessionId: () => 'drs_42',
        webPreviewUrl: () => url,
      }),
    };
  }

  test('the --json payload carries the preview url', async () => {
    reserve();
    const { logs } = await run({ remote: 'eas', json: true }, previewStub('https://preview.example/abc'));
    expect(parseFirst(logs).webPreviewUrl).toBe('https://preview.example/abc');
  });

  test('the human summary prints it too', async () => {
    reserve();
    const { stderr } = await run({ remote: 'eas' }, previewStub('https://preview.example/abc'));
    expect(stderr).toContain('Watch this device: https://preview.example/abc');
  });

  test('a device with no preview omits the key rather than carrying null', async () => {
    reserve();
    const { logs } = await run({ remote: 'eas', json: true }, previewStub(null));
    expect('webPreviewUrl' in parseFirst(logs)).toBe(false);
  });

  test('a local run has no preview url at all', async () => {
    reserve();
    const { logs } = await run({ json: true });
    expect('webPreviewUrl' in parseFirst(logs)).toBe(false);
  });
});
describe('re-fingerprint after the steps that rewrite fingerprinted files', () => {
  const COLD = 'aaaaaa1111';
  const WARM = 'bbbbbb2222';

  function shifting() {
    let call = 0;
    return async () => iosFingerprint(call++ === 0 ? COLD : WARM);
  }

  test.each([
    ['prebuild', 'throws'],
    ['prebuild', 'returns no hash'],
    ['pod install', 'throws'],
    ['pod install', 'returns no hash'],
  ])('does not cache when the fingerprint after %s %s', async (mutation, failure) => {
    reserve();
    let fingerprintCalls = 0;
    const configuredUploads: unknown[] = [];
    const { logs, calls, exitCode, stderr, appPath } = await run(
      { json: true },
      {
        detectIsExpo: () => true,
        planPrebuild: () => (mutation === 'prebuild' ? 'generate' : 'none'),
        readPodState: () =>
          mutation === 'pod install'
            ? { hasPodfile: true, lockText: 'A', manifestText: 'B' }
            : { hasPodfile: false, lockText: null, manifestText: null },
        fingerprint: async () => {
          if (fingerprintCalls++ === 0) return iosFingerprint(COLD);
          if (failure === 'throws') throw new Error('unable to read updated native inputs');
          return { uncertain: 'unable to read updated native inputs' };
        },
        resolveCacheProviderConfig: () => ({ provider: './cache.cjs', options: {}, baseDir: root }),
        loadCacheProvider: async () => ({
          name: './cache.cjs',
          provider: { builds: { resolve: () => null, store: (input: unknown) => configuredUploads.push(input) } },
        }),
        loadProjectProvider: async () => ({ provider: { easCli: '/fixture/eas' }, name: 'eas' }),
      },
    );

    expect(fingerprintCalls).toBe(2);
    expect(exitCode).toBeNull();
    expect(calls.args.installIosApp.appPath).toBe(appPath);
    expect(calls.order.includes('releaseBuildLock')).toBe(true);
    expect(calls.order.includes('storeBuild')).toBe(false);
    expect(configuredUploads).toEqual([]);
    expect(calls.order.includes('uploadRemote')).toBe(false);
    expect(calls.order.filter((call) => call === 'resolveBuild')).toHaveLength(1);
    const facts = parseFirst(logs);
    expect(facts.fingerprint).toBeNull();
    expect(facts.cacheKey).toBeNull();
    const state = readWorkspaceState(root) as WorkspaceState;
    expect(state.lastBuild?.fingerprint).toBeNull();
    expect(state.lastBuild?.cacheKey).toBeNull();
    expect(state.launches?.ios).toEqual({
      appId: 'com.example.app',
      deviceId: UDID,
      metroPort: 8082,
      release: false,
      launchedAt: expect.any(String),
      artifact: expect.objectContaining({ fingerprint: null, cacheKey: null, cacheHit: false }),
    });
    expect(stderr).toContain(`unavailable after ${mutation}; the build will be installed but not cached`);
  });

  test.each([undefined, 'App Staging'])(
    'post-prebuild storage matches the next lookup with scheme %s',
    async (scheme) => {
      reserve();
      const lookedUp: string[] = [];
      const cold = await run(
        { scheme },
        {
          detectIsExpo: () => true,
          planPrebuild: () => 'generate',
          readPodState: () => ({ hasPodfile: true, lockText: 'A', manifestText: 'B' }),
          fingerprint: shifting(),
          resolveBuild: (_platform, key) => {
            lookedUp.push(key);
            return null;
          },
          discoverXcodeProject: () => ({ kind: 'workspace', flag: '-workspace', path: '/app/ios/App.xcworkspace' }),
          resolveScheme: () => ({ scheme: scheme ?? 'App' }),
        },
      );
      expect(cold.exitCode).toBe(null);
      const storedKey = cold.calls.args.storeBuild.key;
      expect(lookedUp[0]).toMatch(new RegExp(`^${COLD}`));
      expect(String(storedKey)).toMatch(new RegExp(`^${WARM}`));

      const warm = await run(
        { scheme },
        {
          fingerprint: async () => iosFingerprint(WARM),
          discoverXcodeProject: () => ({ kind: 'workspace', flag: '-workspace', path: '/app/ios/App.xcworkspace' }),
          resolveScheme: () => ({ scheme: scheme ?? 'App' }),
        },
      );
      expect(warm.calls.args.resolveBuild.key).toBe(storedKey);
    },
  );

  test.each([
    ['a gitignored CNG ios/ generated from another fingerprint is regenerated clean', true, /regenerated clean/],
    ['an untracked CNG ios/ git does not ignore is updated in place', false, /updated in place/],
  ])('%s and pod installed before the build is stored', async (_name, ignored, prebuildLine) => {
    reserve();
    resetExecutor();
    const realExecutor = getExecutor();
    setExecutor(
      makeExecutor({
        runFile: (file, args, options) => (file === 'cp' ? realExecutor.runFile(file, args, options) : ''),
        runFileQuiet: (file, args, options) =>
          file === 'git' && args.includes('check-ignore') ? realExecutor.runFileQuiet(file, args, options) : null,
      }),
    );
    execFileSync('git', ['init', '-q', root]);
    if (ignored) writeFileSync(join(root, '.gitignore'), '/ios\n');
    mkdirSync(join(root, 'ios'), { recursive: true });
    recordPrebuild(root, 'ios', 'older-fingerprint');
    let planned: unknown[] = [];
    let prebuildArgs: unknown[] = [];
    let recordDuringPrebuild: unknown = 'unread';
    const { exitCode, errs, calls } = await run(
      {},
      {
        detectIsExpo: () => true,
        planPrebuild: (...args) => {
          planned = args;
          return 'regenerate';
        },
        runPrebuild: async (...args) => {
          prebuildArgs = args;
          const prebuild = readWorkspaceState(root)?.prebuild;
          recordDuringPrebuild =
            prebuild && typeof prebuild === 'object' && 'ios' in prebuild ? prebuild.ios : undefined;
          return { ok: true, durationMs: 42000 };
        },
        readPodState: () => ({ hasPodfile: true, lockText: 'A', manifestText: 'A' }),
        fingerprint: shifting(),
      },
    );
    expect(exitCode).toBe(null);
    expect(calls.order.includes('runPodInstall')).toBe(true);
    expect(planned).toEqual([root, 'ios', { isExpo: true, fingerprint: COLD, native: 'tracked' }]);
    expect(prebuildArgs[3]).toEqual({ clean: ignored, keepLocal: true });
    expect(recordDuringPrebuild).toEqual(null);
    expect(errs.join('\n')).toMatch(
      new RegExp(`prebuild +ios/ not generated from this fingerprint -> ${prebuildLine.source}`),
    );
    expect(errs.join('\n')).toMatch(/pods +prebuild updated ios\/ -> installed/);
    expect(readWorkspaceState(root)?.prebuild).toEqual({
      ios: { schema: FINGERPRINT_SCHEMA, hash: WARM },
    });
    expect(String(calls.args.storeBuild.key)).toMatch(new RegExp(`^${WARM}`));
  });

  test('a native dir the fingerprint leaves out but git tracks is refused before anything compiles or stores', async () => {
    reserve();
    const { exitCode, errs, calls } = await run({}, { detectIsExpo: () => true, planPrebuild: () => 'refuse' });
    expect(exitCode).toBe(1);
    expect(errs.join('\n')).toMatch(/STIM_PREBUILD_FAILED/);
    for (const call of ['runPrebuild', 'runPodInstall', 'buildIos', 'storeBuild']) {
      expect(calls.order.includes(call)).toBe(false);
    }
  });

  test('the shift is one dim line naming both short hashes, and the payload reports what was stored', async () => {
    reserve();
    const { logs, errs, calls } = await run(
      { json: true },
      {
        detectIsExpo: () => true,
        planPrebuild: () => 'generate',
        readPodState: () => ({ hasPodfile: true, lockText: 'A', manifestText: 'B' }),
        fingerprint: shifting(),
      },
    );
    const shift = errs.find((line) => /^  fingerprint\s+\S+ -> /.test(line));
    assert(shift, 'expected a fingerprint shift line on stderr');
    expect(shift).toMatch(/aaaaaa\.\. -> bbbbbb\.\./);
    expect(shift).toMatch(/\(after prebuild, pod install\)$/);

    const facts = parseFirst(logs);
    expect(facts.fingerprint).toBe(WARM);
    expect(facts.cacheKey).toBe(calls.args.storeBuild.key);

    const state = readWorkspaceState(root) as WorkspaceState;
    expect((state.lastBuild as Record<string, unknown>).fingerprint).toBe(WARM);
    expect((state.lastBuild as Record<string, unknown>).cacheKey).toBe(calls.args.storeBuild.key);
  });

  test('a launch failure after a post-shift hit records the post-shift key, so the next miss has a baseline', async () => {
    reserve();
    const cachedApp = join(tmpHome, 'build-cache', 'ios', `${WARM}-debug-sim-arm64`, 'Fixture.app');
    const { exitCode } = await run(
      {},
      {
        detectIsExpo: () => true,
        planPrebuild: () => 'generate',
        fingerprint: shifting(),
        resolveBuild: (_platform, key) => (key.startsWith(WARM) ? cachedApp : null),
        launchIosApp: () => ({ failed: true, code: 'STIM_LAUNCH_FAILED', reason: 'launch timed out' }),
      },
    );
    expect(exitCode).toBe(1);
    const last = (readWorkspaceState(root) as WorkspaceState).lastIosBuild as Record<string, unknown>;
    expect(last).toMatchObject({ status: 'failed', fingerprint: WARM, cacheHit: 'local' });
    expect(String(last.cacheKey)).toMatch(new RegExp(`^${WARM}`));
  });

  test('after a memo hit, the post-prebuild key comes from a full fingerprint, not the memo', async () => {
    reserve();
    let full = 0;
    const cachedApp = join(tmpHome, 'build-cache', 'ios', `${WARM}-debug-sim-arm64`, 'Fixture.app');
    const { logs, errs, calls } = await run(
      { json: true },
      {
        detectIsExpo: () => true,
        planPrebuild: () => 'generate',
        fingerprintForBuild: async () => ({
          fingerprint: iosFingerprint(COLD, { from: 'index' }),
          check: {
            join: async () => ({ status: 'confirmed', recorded: COLD, current: COLD }),
            settle: async () => ({ status: 'confirmed', recorded: COLD, current: COLD }),
            cancel: async () => {},
          },
        }),
        fingerprint: async () => {
          full++;
          return iosFingerprint(WARM);
        },
        resolveBuild: (_platform, key) => (key.startsWith(WARM) ? cachedApp : null),
      },
    );
    expect(calls.order.includes('runPrebuild')).toBe(true);
    expect(full).toBeGreaterThan(0);
    expect(errs.find((line) => /^  fingerprint\s+\S+ -> /.test(line))).toMatch(/aaaaaa\.\. -> bbbbbb\.\./);
    expect(calls.args.installIosApp.appPath).toBe(cachedApp);
    expect(parseFirst(logs).fingerprint).toBe(WARM);
  });

  test.each([false, true])('a post-shift hit preserves a prior shared-build wait: %s', async (waited) => {
    reserve();
    let acquires = 0;
    const cachedApp = join(tmpHome, 'build-cache', 'ios', `${WARM}-debug-sim-arm64`, 'Fixture.app');
    const { logs, errs, calls } = await run(
      { json: true },
      {
        detectIsExpo: () => true,
        planPrebuild: () => 'generate',
        fingerprint: shifting(),
        resolveBuild: (_platform, key) => (key.startsWith(WARM) ? cachedApp : null),
        ...(waited
          ? {
              acquireBuildLock: () =>
                ++acquires === 1
                  ? { held: { pid: 41233, projectRoot: '/w/builder', startedAt: null, logFile: null } }
                  : {
                      acquired: true as const,
                      path: '/lock',
                      lock: { pid: process.pid, projectRoot: root, startedAt: null, logFile: null },
                    },
              waitForBuild: async () => ({ lockReleased: true as const, waitedMs: 4000 }),
            }
          : {}),
      },
    );
    expect(calls.order.includes('runPrebuild')).toBe(true);
    expect(calls.order.includes('buildIos')).toBe(false);
    expect(calls.order.includes('storeBuild')).toBe(false);
    expect(calls.args.installIosApp.appPath).toBe(cachedApp);
    expect(errs.join('\n')).toMatch(/^  cache {7}hit bbbbbb\.\. \(post-prebuild key\)$/m);

    const facts = parseFirst(logs);
    expect(facts.cacheHit).toBe('local');
    expect(facts.fingerprint).toBe(WARM);
    expect(facts.cacheKey).toBe(`${WARM}-debug-sim-arm64`);
    expect(facts.waitedForBuild).toEqual(waited ? { pid: 41233, ms: 4000 } : null);
    expect(errs.join('\n')).not.toMatch(/FAILED without an artifact|RETRY:/);
    expect(/waited 4s for \/w\/builder's build -> installed from cache/.test(errs.join('\n'))).toBe(waited);
  });

  test('a post-shift hit on a Release build swaps the JS in, exactly as a first-pass hit does', async () => {
    reserve();
    const cachedApp = join(tmpHome, 'build-cache', 'ios', `${WARM}-release-sim-arm64`, 'Fixture.app');
    const { calls } = await run(
      { configuration: 'Release' },
      {
        detectIsExpo: () => true,
        planPrebuild: () => 'generate',
        fingerprint: shifting(),
        resolveBuild: (_platform, key) => (key.startsWith(WARM) ? cachedApp : null),
      },
    );
    expect(calls.args.swapJsBundle.cachedAppPath).toBe(cachedApp);
    expect(calls.order.includes('buildIos')).toBe(false);
    expect(calls.args.installIosApp.appPath).toBe(join(root, 'js-swap', 'Fixture.app'));
  });

  test('a post-shift hit whose swap fails falls back to a build, as a first-pass failure does', async () => {
    reserve();
    const cachedApp = join(tmpHome, 'build-cache', 'ios', `${WARM}-release-sim-arm64`, 'Fixture.app');
    const { calls } = await run(
      { configuration: 'Release' },
      {
        detectIsExpo: () => true,
        planPrebuild: () => 'generate',
        fingerprint: shifting(),
        resolveBuild: (_platform, key) => (key.startsWith(WARM) ? cachedApp : null),
        swapJsBundle: async () => ({ ok: false, step: 'bundle', reason: 'hermesc not found' }),
      },
    );
    expect(calls.order.includes('buildIos')).toBe(true);
    expect(String(calls.args.storeBuild.key)).toBe(`${WARM}-release-sim-arm64`);
  });

  test('a post-shift MISS builds and stores under the new key', async () => {
    reserve();
    const lookedUp: string[] = [];
    const { calls } = await run(
      {},
      {
        detectIsExpo: () => true,
        planPrebuild: () => 'generate',
        fingerprint: shifting(),
        resolveBuild: (_platform, key) => {
          lookedUp.push(key);
          return null;
        },
      },
    );
    expect(lookedUp.length).toBe(2);
    expect(lookedUp[1]).toBe(`${WARM}-debug-sim-arm64`);
    expect(calls.order.includes('buildIos')).toBe(true);
    expect(calls.args.storeBuild.key).toBe(`${WARM}-debug-sim-arm64`);
  });

  test('a hash that does not move costs no line and stores under the key it looked up', async () => {
    reserve();
    const { errs, calls } = await run(
      {},
      {
        detectIsExpo: () => true,
        planPrebuild: () => 'generate',
        readPodState: () => ({ hasPodfile: true, lockText: 'A', manifestText: 'B' }),
      },
    );
    expect(errs.some((line) => /^  fingerprint\s+\S+ -> /.test(line))).toBe(false);
    expect(calls.args.storeBuild.key).toBe(calls.args.resolveBuild.key);
    expect(calls.order.filter((c) => c === 'resolveBuild').length).toBe(1);
  });

  test('a warm tree runs no mutating step, so the fingerprint is computed once before the build and once after it', async () => {
    reserve();
    const { calls } = await run();
    expect(calls.order.filter((c) => c === 'fingerprint' || c === 'buildIos')).toEqual([
      'fingerprint',
      'buildIos',
      'fingerprint',
    ]);
  });

  describe('an input edited while the build runs', () => {
    function configFingerprint(file: string) {
      return async () => {
        const config = readFileSync(file, 'utf8');
        return iosFingerprint(config === 'portrait' ? COLD : WARM, {
          inputs: [{ name: 'config', kind: 'config', hash: config }],
        });
      };
    }

    test.each([
      ['pod install', 'runPodInstall'],
      ['xcodebuild', 'buildIos'],
    ])('an app config edit during %s stores nothing and installs what was built', async (_label, step) => {
      reserve();
      const config = join(root, 'app.config.ts');
      writeFileSync(config, 'portrait');
      const configuredUploads: unknown[] = [];
      const { logs, calls, exitCode, stderr, appPath } = await run(
        { json: true },
        {
          detectIsExpo: () => true,
          planPrebuild: () => 'generate',
          readPodState: () => ({ hasPodfile: true, lockText: 'A', manifestText: 'B' }),
          fingerprint: configFingerprint(config),
          runPodInstall: async () => {
            if (step === 'runPodInstall') writeFileSync(config, 'landscape');
            return { ok: true, durationMs: 18000 };
          },
          buildIos: async () => {
            if (step === 'buildIos') writeFileSync(config, 'landscape');
            return makeIosBuildSuccess({
              appPath: join(root, 'build', 'Fixture.app'),
              bundleId: 'com.example.app',
              durationMs: 161000,
              scheme: 'Fixture',
            });
          },
          resolveCacheProviderConfig: () => ({ provider: './cache.cjs', options: {}, baseDir: root }),
          loadCacheProvider: async () => ({
            name: './cache.cjs',
            provider: { builds: { resolve: () => null, store: (input: unknown) => configuredUploads.push(input) } },
          }),
          loadProjectProvider: async () => ({ provider: { easCli: '/fixture/eas' }, name: 'eas' }),
        },
      );

      expect(exitCode).toBeNull();
      expect(calls.args.installIosApp.appPath).toBe(appPath);
      expect(calls.order.includes('storeBuild')).toBe(false);
      expect(configuredUploads).toEqual([]);
      expect(calls.order.includes('uploadRemote')).toBe(false);
      const facts = parseFirst(logs);
      expect(facts.fingerprint).toBeNull();
      expect(facts.cacheKey).toBeNull();
      const state = readWorkspaceState(root) as WorkspaceState;
      expect(state.lastBuild?.cacheKey).toBeNull();
      expect(state.prebuild).toEqual({
        ios: step === 'runPodInstall' ? null : { schema: FINGERPRINT_SCHEMA, hash: COLD },
      });
      expect(stderr).toContain('config changed while the build ran');
    });

    function resolvedConfigFingerprint(file: string) {
      return async () => {
        const contents = readFileSync(file, 'utf8');
        return iosFingerprint(contents.includes('bundleIdentifier') ? WARM : COLD, {
          inputs: [{ name: 'config', kind: 'config', hash: contents }],
          config: JSON.parse(contents),
        });
      };
    }

    test('the bundle identifier prebuild writes into app.json is stored under the post-prebuild key', async () => {
      reserve();
      const config = join(root, 'app.json');
      writeFileSync(config, JSON.stringify({ name: 'app', ios: { supportsTablet: true } }));
      const { calls, exitCode } = await run(
        {},
        {
          detectIsExpo: () => true,
          planPrebuild: () => 'generate',
          readPodState: () => ({ hasPodfile: true, lockText: 'A', manifestText: 'B' }),
          fingerprint: resolvedConfigFingerprint(config),
          runPrebuild: async () => {
            writeFileSync(
              config,
              JSON.stringify({ name: 'app', ios: { bundleIdentifier: 'com.anonymous.app', supportsTablet: true } }),
            );
            return { ok: true, durationMs: 42000 };
          },
        },
      );

      expect(exitCode).toBeNull();
      expect(calls.args.storeBuild.key).toBe(`${WARM}-debug-sim-arm64`);
      expect(readWorkspaceState(root)?.prebuild).toEqual({
        ios: { schema: FINGERPRINT_SCHEMA, hash: WARM },
      });
    });

    test('a config edit during pod install is not installed from an entry at the post-mutation key', async () => {
      reserve();
      const config = join(root, 'app.config.ts');
      writeFileSync(config, 'portrait');
      const cachedApp = join(tmpHome, 'build-cache', 'ios', `${WARM}-debug-sim-arm64`, 'Fixture.app');
      const { calls, exitCode } = await run(
        {},
        {
          detectIsExpo: () => true,
          planPrebuild: () => 'generate',
          readPodState: () => ({ hasPodfile: true, lockText: 'A', manifestText: 'B' }),
          fingerprint: configFingerprint(config),
          runPodInstall: async () => {
            writeFileSync(config, 'landscape');
            return { ok: true, durationMs: 18000 };
          },
          resolveBuild: (_platform, key) => (key.startsWith(WARM) ? cachedApp : null),
        },
      );

      expect(exitCode).toBeNull();
      expect(calls.order.includes('buildIos')).toBe(true);
      expect(calls.args.installIosApp.appPath).not.toBe(cachedApp);
      expect(calls.order.includes('storeBuild')).toBe(false);
      expect((readWorkspaceState(root) as WorkspaceState).prebuild).toEqual({ ios: null });
    });

    test('a native dependency edit during xcodebuild prevents storing the artifact', async () => {
      reserve();
      const manifest = join(root, 'generated.txt');
      writeFileSync(manifest, 'before');
      const { calls, errs } = await run(
        {},
        {
          fingerprint: async () => {
            const contents = readFileSync(manifest, 'utf8');
            return iosFingerprint(contents === 'before' ? COLD : WARM, {
              inputs: [{ name: 'npm:example/ios/Generated.h', kind: 'file', hash: contents }],
            });
          },
          buildIos: async () => {
            writeFileSync(manifest, 'after');
            return makeIosBuildSuccess({
              appPath: join(root, 'build', 'Fixture.app'),
              bundleId: 'com.example.app',
              durationMs: 161000,
              scheme: 'Fixture',
            });
          },
        },
      );

      expect(calls.order).not.toContain('storeBuild');
      expect(errs.join('\n')).toContain('npm:example/ios/Generated.h changed while the build ran');
    });
  });
});

test('a first miss lists untracked files under the native dirs and points at .fingerprintignore', async () => {
  reserve();
  const asked: unknown[] = [];
  const { errs } = await run(
    {},
    {
      untrackedNativeFiles: (args) => {
        asked.push(args);
        return ['ios/scratch.txt', 'android/local.properties'];
      },
    },
  );
  expect(asked).toEqual([{ projectRoot: root, iosProjectPath: 'ios' }]);
  const line = errs.find((e) => e.includes('untracked'));
  assert(line, 'expected the untracked-files note on stderr');
  expect(line).toMatch(/ios\/scratch\.txt, android\/local\.properties/);
  expect(line).toMatch(/\.fingerprintignore/);
});

test('ios.projectPath on an Expo app refuses the run and the plan', async () => {
  mkdirSync(join(root, 'Fixture.xcworkspace'));
  writeFileSync(join(root, '.stim.json'), JSON.stringify({ ios: { projectPath: '.' } }));
  const deps = { detectIsExpo: () => true };
  const ran = await run({ metroCheck: false, json: true }, deps);
  expect([...ran.logs, ...ran.errs].join('\n')).toContain('bare React Native apps only');
  const planned = await run({ plan: true, json: true }, deps);
  expect([...planned.logs, ...planned.errs].join('\n')).toContain('bare React Native apps only');
});

test('ios.projectPath set to the app directory reaches pods, the Xcode build, fingerprinting and untracked files', async () => {
  mkdirSync(join(root, 'Fixture.xcworkspace'));
  writeFileSync(join(root, '.stim.json'), JSON.stringify({ ios: { projectPath: '.' } }));
  const podDirs: unknown[] = [];
  const fingerprintOptions: unknown[] = [];
  const untracked: unknown[] = [];
  const { calls, exitCode } = await run(
    { metroCheck: false },
    {
      readPodState: (_root: string, directory?: string) => {
        podDirs.push(directory);
        return { hasPodfile: false, lockText: null, manifestText: null };
      },
      fingerprint: async (_path: string, target: unknown) => {
        fingerprintOptions.push(target);
        return iosFingerprint(FINGERPRINT);
      },
      untrackedNativeFiles: (args: unknown) => {
        untracked.push(args);
        return [];
      },
    },
  );
  expect(exitCode).toBe(null);
  expect(podDirs).toContain(root);
  expect(fingerprintOptions).toContainEqual(expect.objectContaining({ iosProjectPath: '.' }));
  expect(untracked).toEqual([{ projectRoot: root, iosProjectPath: '.' }]);
  expect(calls.args.buildIos).toMatchObject({ iosDir: root });
});

test('a miss that CAN be diffed says what changed instead of guessing at untracked files', async () => {
  reserve();
  writeWorkspaceState(root, { lastBuild: { platform: 'ios', fingerprint: 'oldhash', cacheKey: 'old-key' } });
  const entry = join(tmpHome, 'build-cache', 'ios', 'old-key');
  mkdirSync(entry, { recursive: true });
  writeFileSync(
    join(entry, 'inputs.json'),
    JSON.stringify({
      schema: FINGERPRINT_SCHEMA,
      hash: 'oldhash',
      inputs: [{ name: 'config', kind: 'config', hash: 'old' }],
    }),
  );
  const asked: unknown[] = [];
  const { errs } = await run(
    {},
    {
      untrackedNativeFiles: (args) => {
        asked.push(args);
        return ['ios/scratch.txt'];
      },
      fingerprint: async () =>
        iosFingerprint(FINGERPRINT, { inputs: [{ name: 'config', kind: 'config', hash: 'new' }] }),
    },
  );
  expect(asked.length).toBe(0);
  expect(errs.some((e) => e.includes('untracked'))).toBe(false);
});

describe('launch verification: bundling vs unverified', () => {
  test('a request that arrived reports launched: "bundling" and prints no remedy list', async () => {
    reserve();
    const { logs, errs, exitCode } = await run(
      { json: true },
      { verifyLaunch: async () => ({ verified: false, timedOut: true, requested: true, waitedMs: 20000 }) },
    );
    expect(exitCode).toBe(null);
    expect(parseFirst(logs).launched).toBe('bundling');
    const text = errs.join('\n');
    expect(text).toMatch(/BUNDLING: the app asked port 8082 for its bundle/);
    expect(text).not.toMatch(/DEVELOPMENT SERVERS picker/);
    expect(text).not.toMatch(/Open in <app>\?/);

    const record = buildRecords().find((r) => r.event === 'launch_bundling');
    assert(record, 'expected a launch_bundling record in the build log');
    expect(record.level).toBe('info');
    expect(record.msg).toMatch(/still being built/);
  });

  test('no request at all is still "unverified", with the remedy list', async () => {
    reserve();
    const { logs, errs } = await run(
      { json: true },
      { verifyLaunch: async () => ({ verified: false, timedOut: true, waitedMs: 20000 }) },
    );
    expect(parseFirst(logs).launched).toBe('unverified');
    expect(errs.join('\n')).not.toMatch(/DEVELOPMENT SERVERS picker/);
    expect(errs.join('\n')).toMatch(/Re-launch: xcrun simctl launch/);
    expect(buildRecords().some((r) => r.event === 'launch_unverified')).toBe(true);
  });

  test("verifyLaunch is told this workspace's port, which is what the device log is matched on", async () => {
    reserve(8099);
    const { calls } = await run();
    expect((calls.args.verifyLaunch as { metroPort?: unknown }).metroPort).toBe(8099);
  });
});

describe('single-flight takeover says the previous build failed', () => {
  test('taking the lock over from a dead holder names it and says the inputs are the same', async () => {
    reserve();
    const { errs } = await run(
      {},
      {
        acquireBuildLock: () => ({
          acquired: true,
          path: join(tmpHome, 'build-locks', 'ios-k.lock'),
          lock: { pid: process.pid },
          tookOver: {
            pid: 4242,
            projectRoot: '/w/other',
            startedAt: new Date(Date.now() - 120000).toISOString(),
            logFile: '/w/other/.stim/logs/build-ios.ndjson',
          },
        }),
      },
    );
    const line = errs.find((e) => e.includes('RETRY:'));
    assert(line, 'expected the takeover retry line on stderr');
    expect(line).toMatch(/\/w\/other/);
    expect(line).toMatch(/pid 4242/);
    expect(line).toMatch(/SAME inputs/);
    expect(line).toMatch(/build-ios\.ndjson/);
  });

  test('a builder that died mid-wait produces the same line before this run rebuilds', async () => {
    reserve();
    let attempt = 0;
    const { errs, calls } = await run(
      {},
      {
        acquireBuildLock: () =>
          attempt++ === 0
            ? { held: { pid: 999, projectRoot: '/w/other', startedAt: null, logFile: '/w/other/build.ndjson' } }
            : { acquired: true, path: join(tmpHome, 'build-locks', 'ios-k.lock'), lock: { pid: process.pid } },
        waitForBuild: async () => ({ builderFailed: 'the builder (pid 999) is gone', waitedMs: 1200 }),
      },
    );
    expect(calls.order.includes('buildIos')).toBe(true);
    const line = errs.find((e) => e.includes('RETRY:'));
    assert(line, 'expected the takeover retry line on stderr');
    expect(line).toMatch(/pid 999/);
    expect(line).toMatch(/build\.ndjson/);
  });
});

describe('the project cache provider', () => {
  function providerConfig() {
    return { provider: './cache.cjs', options: { bucket: 'mobile' }, baseDir: root };
  }

  function downloaded(name = 'Fixture.app') {
    const dir = join(root, 'provider-download');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, name);
    writeFileSync(path, 'binary');
    return path;
  }

  function providerDeps(
    builds: Record<string, unknown>,
    record: (name: string, value: unknown) => void = () => {},
  ): LooseDeps {
    return {
      resolveCacheProviderConfig: () => providerConfig(),
      loadCacheProvider: async (input) => {
        record('loadCacheProvider', input);
        return { name: './cache.cjs', provider: { builds } };
      },
    } as LooseDeps;
  }

  test('no configured provider never loads one and keeps the existing order', async () => {
    reserve();
    let loads = 0;
    const { exitCode, calls, errs } = await run(
      {},
      {
        loadCacheProvider: async () => {
          loads += 1;
          return { none: true };
        },
      },
    );

    expect(exitCode).toBe(null);
    expect(loads).toBe(0);
    expect(calls.order.filter((c) => ['resolveBuild', 'storeBuild'].includes(c))).toEqual([
      'resolveBuild',
      'storeBuild',
    ]);
    expect(errs.join('\n')).not.toMatch(/provider/);
  });

  test('a local hit does not load either second tier', async () => {
    reserve();
    let loads = 0;
    const { calls } = await run(
      {},
      {
        resolveBuild: () => '/cache/Fixture.app',
        ...providerDeps({
          resolve: () => {
            throw new Error('the provider must not be consulted after a local hit');
          },
          store: () => {},
        }),
        loadCacheProvider: async () => {
          loads += 1;
          return { name: './cache.cjs', provider: { builds: { resolve: () => null, store: () => {} } } };
        },
      },
    );

    expect(loads).toBe(0);
    expect(calls.order.includes('loadProjectProvider')).toBe(false);
    expect(calls.order.includes('buildIos')).toBe(false);
  });

  test('a provider hit is stored locally and never reaches the Expo provider', async () => {
    reserve();
    const artifact = downloaded();
    const seen: Array<{ name: string; value: unknown }> = [];
    const { exitCode, calls, errs, logs } = await run(
      { json: true },
      providerDeps(
        {
          resolve: (input: { key: string; platform: string; destinationDir: string }) => {
            seen.push({ name: 'resolve', value: input });
            return artifact;
          },
          store: () => {},
        },
        (name, value) => seen.push({ name, value }),
      ),
    );

    expect(exitCode).toBe(null);
    expect(calls.order.includes('buildIos')).toBe(false);
    expect(calls.order.includes('loadProjectProvider')).toBe(false);
    expect(calls.args.storeBuild.path).toBe(artifact);
    expect(errs.join('\n')).toMatch(/^ {2}cache {7}provider hit \(\.\/cache\.cjs\) -> stored locally$/m);
    expect(parseFirst(logs).cacheHit).toBe('remote');
    expect(seen[0]).toMatchObject({
      name: 'loadCacheProvider',
      value: { projectRoot: root, config: providerConfig() },
    });
    expect(seen[1]?.value).toMatchObject({ platform: 'ios', key: `${FINGERPRINT}-debug-sim-arm64` });
  });

  test('the summary names the provider a hit came from', async () => {
    reserve();
    const artifact = downloaded();
    const { logs } = await run({}, providerDeps({ resolve: () => artifact, store: () => {} }));

    expect(logs.join('\n')).toMatch(/OK: [^\n]*from \.\/cache\.cjs/);
    expect(logs.join('\n')).toMatch(/^ {2}cache {7}from \.\/cache\.cjs$/m);
    expect(logs.join('\n')).not.toMatch(/the remote cache/);
  });

  test('a provider miss falls through to the Expo provider, the build lock, then the build', async () => {
    reserve();
    const { exitCode, calls } = await run(
      {},
      {
        detectIsExpo: () => true,
        ...providerDeps({ resolve: () => null, store: () => {} }),
      },
    );

    expect(exitCode).toBe(null);
    expect(
      calls.order.filter((c) =>
        ['resolveBuild', 'loadProjectProvider', 'acquireBuildLock', 'buildIos', 'storeBuild'].includes(c),
      ),
    ).toEqual(['resolveBuild', 'loadProjectProvider', 'acquireBuildLock', 'buildIos', 'storeBuild']);
    expect(calls.args.loadProjectProvider.config).toBeNull();
  });

  test.each([
    { buildCacheProvider: 'eas', warnings: [/eas-build-cache-provider/] },
    { buildCacheProvider: { plugin: './custom.cjs' }, warnings: [] },
  ])(
    'a Stim provider miss with Expo $buildCacheProvider reports only actionable warnings',
    async ({ buildCacheProvider, warnings }) => {
      reserve();
      writeFileSync(join(root, 'app.json'), JSON.stringify({ expo: { buildCacheProvider } }));
      const { exitCode, calls, errs } = await run(
        {},
        {
          detectIsExpo: () => true,
          loadProjectProvider,
          ...providerDeps({ resolve: () => null, store: () => {} }),
        },
      );

      expect(exitCode).toBeNull();
      expect(calls.order).not.toContain('resolveRemote');
      expect(calls.order).toContain('buildIos');
      const notices = errs
        .join('\n')
        .split('\n')
        .filter((line) => /provider not usable/.test(line));
      expect(notices).toEqual(warnings.map((pattern) => expect.stringMatching(pattern)));
    },
  );

  test('a fresh build uploads to the provider and the Expo provider independently', async () => {
    reserve();
    const uploads: unknown[] = [];
    const { exitCode, errs, calls } = await run(
      {},
      {
        detectIsExpo: () => true,
        loadProjectProvider: async () => ({ provider: { easCli: '/fixture/eas' }, name: 'eas' }),
        ...providerDeps({
          resolve: () => null,
          store: (input: unknown) => {
            uploads.push(input);
          },
        }),
      },
    );

    expect(exitCode).toBe(null);
    expect(calls.order.includes('uploadRemote')).toBe(true);
    expect(uploads.length).toBe(1);
    expect(uploads[0]).toMatchObject({ platform: 'ios', key: `${FINGERPRINT}-debug-sim-arm64`, overwrite: false });
    expect(errs.join('\n')).toMatch(/^ {2}cache {7}uploaded \(\.\/cache\.cjs\)$/m);
  });

  test('--no-build-cache skips the provider read and still uploads', async () => {
    reserve();
    const uploads: unknown[] = [];
    const { exitCode, calls } = await run(
      { buildCache: false },
      providerDeps({
        resolve: () => {
          throw new Error('the provider must not be read with --no-build-cache');
        },
        store: (input: unknown) => {
          uploads.push(input);
        },
      }),
    );

    expect(exitCode).toBe(null);
    expect(calls.order.includes('buildIos')).toBe(true);
    expect(uploads.length).toBe(1);
    expect(uploads[0]).toMatchObject({ overwrite: true });
  });

  test('an unusable provider reports once and the build still succeeds', async () => {
    reserve();
    const { exitCode, errs, calls } = await run(
      {},
      {
        resolveCacheProviderConfig: () => providerConfig(),
        loadCacheProvider: async () => ({ name: './cache.cjs', unavailable: 'missing credentials' }),
      },
    );

    expect(exitCode).toBe(null);
    expect(calls.order.includes('buildIos')).toBe(true);
    const notices = errs.filter((line) => /provider not usable/.test(line));
    expect(notices.length).toBe(1);
    expect(notices[0]).toMatch(/provider not usable \(\.\/cache\.cjs\): missing credentials; using local cache/);
  });

  test('a provider read failure and an upload failure keep the build successful', async () => {
    reserve();
    const { exitCode, errs, calls } = await run(
      {},
      providerDeps({
        resolve: () => {
          throw new Error('unauthorized');
        },
        store: () => {
          throw new Error('upload denied');
        },
      }),
    );

    expect(exitCode).toBe(null);
    expect(calls.order.includes('buildIos')).toBe(true);
    expect(errs.join('\n')).toMatch(/\.\/cache\.cjs could not be used: unauthorized; building instead/);
    expect(errs.join('\n')).toMatch(/\.\/cache\.cjs upload failed: upload denied/);
  });
});

test('an unusable cache.provider value is reported once and the run continues', async () => {
  reserve();
  writeFileSync(join(root, '.stim.json'), JSON.stringify({ cache: { provider: '  ' } }));
  const { exitCode, errs, calls } = await run(
    {},
    {
      repoRoot: () => root,
      loadCacheProvider: async () => {
        throw new Error('an invalid setting must not reach the loader');
      },
    },
  );

  expect(exitCode).toBe(null);
  expect(calls.order.includes('buildIos')).toBe(true);
  const notices = errs.filter((line) => line.includes('Invalid cache.provider setting'));
  expect(notices.length).toBe(1);
  expect(notices[0]).toMatch(/Using the local cache\./);
});

test('a wrong-typed cache.provider setting is refused before the build', async () => {
  reserve();
  writeFileSync(join(root, '.stim.json'), JSON.stringify({ cache: { provider: 42 } }));
  const { exitCode, errs, calls } = await run(
    {},
    {
      repoRoot: () => root,
      loadCacheProvider: async () => {
        throw new Error('an invalid setting must not reach the loader');
      },
    },
  );

  expect(exitCode).toBe(1);
  expect(calls.order.includes('buildIos')).toBe(false);
  expect(errs.join('\n')).toContain('Invalid cache.provider setting 42. Expected a string.');
});

test('a local hit leaves no provider download directory behind', async () => {
  reserve();
  const { exitCode } = await run(
    {},
    {
      resolveBuild: () => '/cache/Fixture.app',
      resolveCacheProviderConfig: () => ({ provider: './cache.cjs', options: {}, baseDir: root }),
      loadCacheProvider: async () => ({
        name: './cache.cjs',
        provider: { builds: { resolve: () => null, store: () => {} } },
      }),
    },
  );

  expect(exitCode).toBe(null);
  expect(existsSync(join(workspaceDir(root), 'cache-provider'))).toBe(false);
});

describe('an app the simulator already holds', () => {
  test('the install proof and dev-client preparation get separate phase lines', async () => {
    reserve();
    const { logs, stderr } = await run(
      { json: true },
      {
        devClientScheme: () => 'fixture',
        installIosApp: (args) => ({
          ok: true,
          appPath: args.appPath,
          skipped: true,
          artifactDurationMs: 45_600,
          devClientPreparationDurationMs: 1200,
        }),
      },
    );

    expect(stderr).toMatch(/^  install {5}unchanged \(stim-fixture already has this build\) \(45\.6s\)$/m);
    expect(stderr).toMatch(/^  install {5}dev client prepared \(1\.2s\)$/m);
    expect(parseFirst(logs).installSkipped).toBe(true);
  });

  test('approvals the install wrote are recorded for that simulator, and recorded ones are passed on', async () => {
    const keys = ['bridge-->com.example.app', 'bridge-->fixture'];
    for (const [recorded, expected] of [
      [[], [[UDID, keys, 'default']]],
      [keys, []],
    ] as const) {
      reserve();
      const recordedCalls: unknown[] = [];
      let installArgs: unknown;
      const { calls } = await run(
        { json: true },
        {
          devClientScheme: () => 'fixture',
          devClientTakesDevMenuParams: () => true,
          ensureOwnedDevice: async () => ({
            deviceUdid: UDID,
            deviceName: 'stim-fixture',
            owned: true,
            schemeApprovals: recorded,
          }),
          installIosApp: (args) => {
            installArgs = args;
            return { ok: true, appPath: args.appPath, ...(recorded.length ? {} : { schemeApprovals: keys }) };
          },
          recordIosSchemeApprovals: (_root, udid, approvals, slot) => {
            recordedCalls.push([udid, approvals, slot]);
          },
        },
      );
      expect(installArgs).toMatchObject({ schemeApprovals: recorded });
      expect(calls.args.launchIosApp).toMatchObject({ devMenuParams: true });
      expect(recordedCalls).toEqual(expected);
    }
  });

  test('an install that really ran reports installSkipped false', async () => {
    reserve();
    const { logs, stderr } = await run({ json: true });

    expect(stderr).not.toMatch(/skipped/);
    expect(parseFirst(logs).installSkipped).toBe(false);
  });
});

describe('ios --device: selecting a phone and building the device slice', () => {
  const PHONE = '00008030-001A2B3C4D5E802E';

  // The device path copies the bundle aside with the real `cp`, so the fixture
  // has to exist on disk.
  beforeEach(() => {
    mkdirSync(join(root, 'build', 'Fixture.app'), { recursive: true });
  });

  function connected(devices: Array<Record<string, unknown>> = [{ udid: PHONE, name: 'Test Phone' }]) {
    return {
      listIosDevices: () =>
        devices.map((d) => ({
          udid: PHONE,
          name: 'Test Phone',
          bootState: 'booted',
          developerModeStatus: 'enabled',
          pairingState: 'paired',
          transportType: 'wired',
          ...d,
        })),
    };
  }

  test.each([true, false])('only a physical run clears its slot launch: %s', async (physical) => {
    reserve();
    const clearWorkspaceLaunch = vi.fn<(root: string, platform: string, slot?: string) => Promise<void>>(
      async () => {},
    );
    const { exitCode } = await run(
      { ...(physical ? { device: PHONE } : {}), slot: 'tablet', json: true },
      { ...connected(), clearWorkspaceLaunch },
    );
    expect(exitCode).toBe(null);
    expect(clearWorkspaceLaunch.mock.calls).toEqual(physical ? [[root, 'ios', 'tablet']] : []);
  });

  test('--device with an empty udid refuses before anything is spawned', async () => {
    reserve();
    const { errs, exitCode, calls } = await run({ device: '' }, connected());
    expect(exitCode).toBe(1);
    expect(errs.join('\n')).toMatch(/STIM_BAD_ARG/);
    expect(errs.join('\n')).toMatch(/empty UDID/);
    expect(calls.order.includes('fingerprint')).toBe(false);
  });

  test('--device and --remote together refuse, because they name two different devices', async () => {
    reserve();
    const { errs, exitCode } = await run({ device: true, remote: 'proxy' }, connected());
    expect(exitCode).toBe(1);
    expect(errs.join('\n')).toMatch(/STIM_BAD_ARG/);
    expect(errs.join('\n')).toMatch(/Pass only one of --device and --remote/);
  });

  test.each([
    { setting: 'auto', remote: undefined },
    { setting: 'mini', remote: undefined },
    { setting: 'eas', remote: undefined },
    { setting: 'mini', remote: 'local' },
  ])(
    '--device with --remote $remote installs on the phone whatever ios.remote $setting says',
    async ({ setting, remote }) => {
      reserve();
      writeConfigSetting({ scope: 'machine' }, 'remote.machines', ['mini']);
      writeConfigSetting({ scope: 'machine' }, 'ios.remote', setting);
      const automatic = vi.fn<typeof automaticDevicePlacement>();
      const hosted = vi.fn<typeof prepareHostedIos>();
      const backend = vi.fn<NonNullable<IosDeps['resolveRemoteContext']>>();
      const { exitCode, logs } = await run(
        { device: PHONE, ...(remote ? { remote } : {}), json: true },
        {
          ...connected(),
          automaticDevicePlacement: automatic,
          prepareHostedIos: hosted,
          resolveRemoteContext: backend,
        },
      );
      expect(exitCode).toBe(null);
      expect(parseFirst(logs).udid).toBe(PHONE);
      expect(automatic).not.toHaveBeenCalled();
      expect(hosted).not.toHaveBeenCalled();
      expect(backend).not.toHaveBeenCalled();
    },
  );

  test('no connected phone is STIM_NO_DEVICE, and nothing is created to make one', async () => {
    reserve();
    const { errs, exitCode, calls } = await run({ device: true }, { listIosDevices: () => [] });
    expect(exitCode).toBe(1);
    expect(errs.join('\n')).toMatch(/STIM_NO_DEVICE/);
    expect(errs.join('\n')).toMatch(/Developer Mode/);
    expect(calls.order.includes('ensureOwnedDevice')).toBe(false);
    expect(calls.order.includes('checkDeviceCapacity')).toBe(false);
  });

  test('several connected phones no longer refuse: the first free one in id order is taken', async () => {
    reserve();
    const { errs, exitCode, logs } = await run(
      { device: true, json: true },
      connected([{ udid: '00008120-000A11223C44201E', name: 'Second' }, { udid: PHONE }]),
    );
    expect(exitCode).toBe(null);
    expect(errs.join('\n')).not.toMatch(/STIM_NO_DEVICE/);
    expect(parseFirst(logs).udid).toBe(PHONE);
    expect(parseFirst(logs).deviceName).toBe('Test Phone');
  });

  test('two unhealthy cabled phones refuse with each one own reason, not the count message', async () => {
    reserve();
    const SECOND = '00008120-000A11223C44201E';
    const { errs, exitCode } = await run(
      { device: true },
      connected([
        { udid: PHONE, developerModeStatus: 'disabled' },
        { udid: SECOND, name: 'Second', pairingState: 'unpaired' },
      ]),
    );
    expect(exitCode).toBe(1);
    expect(errs.join('\n')).toMatch(/STIM_NO_DEVICE/);
    expect(errs.join('\n')).toMatch(new RegExp(`${PHONE} \\(Test Phone\\) has Developer Mode disabled`));
    expect(errs.join('\n')).toMatch(new RegExp(`${SECOND} \\(Second\\) is connected but unpaired`));
    expect(errs.join('\n')).not.toMatch(/Several devices are connected/);
    expect(errs.join('\n')).not.toMatch(/Name the one to build for/);
  });

  test('a phone another workspace leases is skipped for the free one, whatever the order', async () => {
    reserve();
    takeLease({ root: '/worktree/theirs', platform: 'ios', id: PHONE, kind: 'declared' });
    const { exitCode, logs } = await run(
      { device: true, json: true },
      connected([{ udid: PHONE }, { udid: '00008120-000A11223C44201E', name: 'Second' }]),
    );
    expect(exitCode).toBe(null);
    expect(parseFirst(logs).udid).toBe('00008120-000A11223C44201E');
  });

  test('the phone this workspace leases wins even when another sorts first', async () => {
    reserve();
    const mine = takeLease({ root, platform: 'ios', id: '00008120-000A11223C44201E', kind: 'declared' });
    assert(mine.status === 'taken');
    const { exitCode, logs } = await run(
      { device: true, json: true },
      connected([{ udid: PHONE }, { udid: '00008120-000A11223C44201E', name: 'Second' }]),
    );
    expect(exitCode).toBe(null);
    expect(parseFirst(logs).udid).toBe('00008120-000A11223C44201E');
    expect(parseFirst(logs).lease).toEqual({ kind: 'declared', expiresAt: expect.any(String) });
  });

  test('a leased phone that is not connected refuses rather than silently using another', async () => {
    reserve();
    takeLease({ root, platform: 'ios', id: 'GONE-PHONE', kind: 'declared' });
    const { errs, exitCode, calls } = await run({ device: true }, connected());
    expect(exitCode).toBe(1);
    expect(errs.join('\n')).toMatch(/STIM_NO_DEVICE/);
    expect(errs.join('\n')).toMatch(/This workspace leases GONE-PHONE, and it is not connected/);
    expect(errs.join('\n')).toMatch(/stim device unlock/);
    expect(calls.order.includes('buildIos')).toBe(false);
  });

  test('every connected phone leased elsewhere refuses with all of them named', async () => {
    reserve();
    takeLease({ root: '/worktree/one', platform: 'ios', id: PHONE, deviceName: 'Test Phone', kind: 'declared' });
    takeLease({ root: '/worktree/two', platform: 'ios', id: '00008120-000A11223C44201E', kind: 'declared' });
    const { errs, exitCode, logs } = await run(
      { device: true, json: true, wait: '0' },
      connected([{ udid: PHONE }, { udid: '00008120-000A11223C44201E', name: 'Second' }]),
    );
    expect(exitCode).toBe(1);
    expect(errs.join('\n')).toMatch(/STIM_DEVICE_BUSY/);
    expect(errs.join('\n')).toMatch(/\/worktree\/one/);
    expect(errs.join('\n')).toMatch(/\/worktree\/two/);
    expect(parseFirst(logs).lease).toMatchObject({ platform: 'ios', id: PHONE, holder: '/worktree/one' });
  });

  test('--no-wait with every connected phone leased installs on the first, without a lease', async () => {
    reserve();
    takeLease({ root: '/worktree/one', platform: 'ios', id: PHONE, deviceName: 'Test Phone', kind: 'declared' });
    takeLease({ root: '/worktree/two', platform: 'ios', id: '00008120-000A11223C44201E', kind: 'declared' });
    const { errs, exitCode, logs, calls } = await run(
      { device: true, json: true, wait: false },
      connected([{ udid: PHONE }, { udid: '00008120-000A11223C44201E', name: 'Second' }]),
    );

    expect(exitCode).toBe(null);
    expect(calls.order.includes('installIosDeviceApp')).toBe(true);
    expect(parseFirst(logs).udid).toBe(PHONE);
    expect(parseFirst(logs).lease).toBe(null);
    expect(errs.join('\n')).toMatch(/--no-wait: \/worktree\/one holds Test Phone/);
    expect(listLeaseFiles()).toHaveLength(2);
  });

  test('no connected phone at all still refuses with the resolver own message', async () => {
    reserve();
    const { errs, exitCode } = await run({ device: true }, { listIosDevices: () => [] });
    expect(exitCode).toBe(1);
    expect(errs.join('\n')).toMatch(/No physical iOS device is connected/);
    expect(errs.join('\n')).toMatch(/Developer Mode/);
  });

  test('a named udid still goes through the resolver, not the pool', async () => {
    reserve();
    const { errs, exitCode } = await run({ device: '00008120-000A11223C44201E' }, connected([{ udid: PHONE }]));
    expect(exitCode).toBe(1);
    expect(errs.join('\n')).toMatch(/is not connected\. devicectl reports these devices/);
  });

  test('the one connected phone is used, never owned, and never booted', async () => {
    reserve();
    const { calls } = await run({ device: true }, connected());
    expect(calls.order.includes('ensureOwnedDevice')).toBe(false);
    expect(calls.order.includes('ensureBooted')).toBe(false);
    expect(calls.order.includes('checkDeviceCapacity')).toBe(false);
    expect(getProject(root)?.deviceUdid ?? null).toBe(null);
  });

  test('the build is the iphoneos slice, keyed -device, and carries no signing flag', async () => {
    reserve();
    const { calls } = await run({ device: true, configuration: 'Release' }, connected());
    const build = calls.args.buildIos as Record<string, unknown>;
    expect(build?.sdk).toBe('iphoneos');
    expect(build?.udid).toBe(PHONE);
    expect(build?.destination).toBe(null);
    expect(build?.configuration).toBe('Release');
    const store = calls.args.storeBuild as { key: string };
    expect(store.key).toBe(`${FINGERPRINT}-release-device`);
    const lookup = calls.args.resolveBuild as { key: string };
    expect(lookup.key).toBe(`${FINGERPRINT}-release-device`);
  });

  test('the simulator path is unchanged and still keys -sim, so no cache entry moves', async () => {
    reserve();
    const { calls } = await run({ configuration: 'Release' });
    const store = calls.args.storeBuild as { key: string };
    expect(store.key).toBe(`${FINGERPRINT}-release-sim-arm64`);
    const build = calls.args.buildIos as Record<string, unknown>;
    expect(build?.sdk).toBe(undefined);
  });

  test('it installs and launches with devicectl, never with simctl', async () => {
    reserve();
    const { errs, exitCode, calls, logs } = await run({ device: true, json: true }, connected());
    expect(exitCode).toBe(null);
    expect(calls.order.includes('buildIos')).toBe(true);
    expect(calls.order.includes('storeBuild')).toBe(true);
    expect(calls.order.includes('installIosDeviceApp')).toBe(true);
    expect(calls.order.includes('installIosApp')).toBe(false);
    expect(calls.order.includes('launchIosApp')).toBe(false);
    expect(calls.order.includes('replaceCollector')).toBe(true);
    expect(errs.join('\n')).not.toMatch(/STIM_BAD_ARG/);
    const facts = parseFirst(logs);
    expect(facts.udid).toBe(PHONE);
    expect(facts.launched).toBe(true);
    expect(facts.cacheKey).toBe(`${FINGERPRINT}-debug-device`);
  });

  test('an attached daemon refuses a physical console before stopping the old app or installing', async () => {
    reserve();
    const { exitCode, calls, logs } = await run(
      { device: true, json: true },
      {
        ...connected(),
        checkPhysicalIosLog: async () => ({
          error: 'A physical iOS console cannot use an attached stimd.',
          remedy: 'Run `stim serve` in a foreground terminal, then retry.',
        }),
      },
    );
    expect(exitCode).toBe(1);
    expect(parseFirst(logs)).toMatchObject({
      code: 'STIM_LAUNCH_FAILED',
      remedy: expect.stringContaining('stim serve'),
    });
    expect(calls.order).not.toContain('stopPreviousCollector');
    expect(calls.order).not.toContain('installIosDeviceApp');
    expect(calls.order).not.toContain('replaceCollector');
  });

  test('the phone launch line is the shared shape plus the pid that proves it', async () => {
    reserve();
    const { errs } = await run({ device: true }, connected());
    const text = errs.join('\n');
    expect(text).toMatch(new RegExp(`^  launch {6}com\\.example\\.app pid ${DEVICE_PID} \\(\\d+m?s?\\)$`, 'm'));
    expect(text).not.toMatch(/on the phone/);
    expect(text).not.toMatch(/opened on the dev-client URL/);
  });

  // A phone is in the same state as a simulator here: the first bundle failed,
  // so the app never opened its packager connection and no Metro reload -- from
  // Stim or from agent-device -- can reach it.
  test('a Metro build failure on a live phone routes to the error screen, not a Metro reload', async () => {
    reserve();
    const { errs, exitCode } = await run(
      { device: true },
      {
        ...connected(),
        verifyLaunch: async () => ({
          fatal: true,
          processAlive: true,
          errors: [{ src: 'metro', msg: 'Unable to resolve module ./missing' }],
        }),
      },
    );
    const text = errs.join('\n');
    expect(exitCode).toBe(1);
    expect(text).toContain("press Reload on the app's own error screen");
    expect(text).toContain(`agent-device snapshot -i --platform ios --udid ${PHONE}`);
    expect(text).not.toContain('agent-device metro reload --metro-port');
  });

  // The counterpart of the test above: this bundle loaded, so the app IS a Metro
  // peer and a reload does reach it. A phone cannot use `stim reload`, which acts
  // only on owned local simulators, so agent-device carries the reload instead.
  test('a runtime error on a live phone still recommends a Metro reload', async () => {
    reserve();
    const { errs } = await run(
      { device: true },
      {
        ...connected(),
        verifyLaunch: async () => ({
          verified: true,
          processAlive: true,
          errors: [{ src: 'metro', msg: 'ERROR [Error: root render failed]' }],
        }),
      },
    );
    const text = errs.join('\n');
    expect(text).toMatch(/native app is still running/);
    expect(text).toContain('run `stim reload ios`');
    expect(text).not.toContain("press Reload on the app's own error screen");
  });

  test('the collector is the launch: it carries --physical and the run reads the device pid', async () => {
    reserve();
    const { calls } = await run({ device: true }, connected());
    const collector = calls.args.replaceCollector as Record<string, unknown>;
    expect(collector.physical).toBe(true);
    expect(collector.udid).toBe(PHONE);
    const launch = calls.args.awaitIosDeviceLaunch as Record<string, unknown>;
    expect(launch.udid).toBe(PHONE);
    expect(calls.order.indexOf('replaceCollector')).toBeLessThan(calls.order.indexOf('awaitIosDeviceLaunch'));
  });

  // An upgrade install terminates the running app, which ends the console the
  // previous collector holds: stopping it first keeps a normal reinstall from
  // recording a failure.
  test('the previous collector is stopped BEFORE the install, not as part of the launch', async () => {
    reserve();
    const { calls } = await run({ device: true }, connected());
    expect(calls.order.indexOf('stopPreviousCollector')).toBeLessThan(calls.order.indexOf('installIosDeviceApp'));
    expect(calls.order.indexOf('installIosDeviceApp')).toBeLessThan(calls.order.indexOf('replaceCollector'));
  });

  test('simulator readiness identifies the current device stream', async () => {
    reserve();
    const { calls } = await run({});
    const verify = calls.args.verifyLaunch;
    expect(verify?.deviceStreamId).toBe('stream-5150');
  });

  test('a simulator run without a log stream supplies no stream identity', async () => {
    reserve();
    const { calls } = await run(
      {},
      { replaceCollector: async () => ({ killed: null, streamId: null, error: 'EAGAIN' }) },
    );
    const verify = calls.args.verifyLaunch;
    expect(verify?.deviceStreamId).toBeNull();
  });

  test('the simulator path does not stop its collector early: nothing there holds a console', async () => {
    reserve();
    const { calls } = await run({});
    expect(calls.order.includes('stopPreviousCollector')).toBe(false);
    expect(calls.order.includes('replaceCollector')).toBe(true);
  });

  test('a dev-client app is launched on the LAN payload URL and its ip.txt is left alone', async () => {
    reserve();
    const { calls, errs } = await run(
      { device: true },
      { ...connected(), detectIsExpo: () => true, devClientScheme: () => 'com.example.app' },
    );
    const collector = calls.args.replaceCollector as Record<string, unknown>;
    expect(collector.payloadUrl).toBe(
      `com.example.app://expo-development-client/?url=${encodeURIComponent('http://192.168.1.5:8082/?disableOnboarding=1')}&disableFab=1`,
    );
    expect(calls.order.includes('sealAppForDevice')).toBe(false);
    expect(calls.order.includes('gateProfileForDevice')).toBe(true);
    expect(errs.join('\n')).not.toMatch(/ip\.txt/);
  });

  test('a bare app gets <addr>:<port> in ip.txt on a copy, re-sealed, and no payload URL', async () => {
    reserve();
    let sealedIpTxt: string | null = null;
    const { calls, errs } = await run(
      { device: true },
      {
        ...connected(),
        sealAppForDevice: (args) => {
          sealedIpTxt = readFileSync(join(args.appPath, 'ip.txt'), 'utf-8');
          return { ok: true as const, identity: IDENTITY, mode: 'preserve-metadata' as const };
        },
      },
    );
    expect(sealedIpTxt).toBe('192.168.1.5:8082\n');
    const sealed = calls.args.installIosDeviceApp as Record<string, unknown>;
    expect(String(sealed.appPath)).not.toBe(join(root, 'build', 'Fixture.app'));
    expect(String(sealed.appPath).endsWith('Fixture.app')).toBe(true);
    const collector = calls.args.replaceCollector as Record<string, unknown>;
    expect(collector.payloadUrl).toBe(null);
    expect(errs.join('\n')).toMatch(/ip\.txt\s+192\.168\.1\.5:8082 written into the install copy/);
  });

  test('the pristine artifact is stored before the copy is mutated, and the copy is deleted', async () => {
    reserve();
    const { calls } = await run({ device: true }, connected());
    expect(calls.order.indexOf('storeBuild')).toBeLessThan(calls.order.indexOf('sealAppForDevice'));
    const stored = calls.args.storeBuild as { path: string };
    expect(stored.path).toBe(join(root, 'build', 'Fixture.app'));
    expect(existsSync(join(root, 'build', 'Fixture.app', 'ip.txt'))).toBe(false);
    const installed = calls.args.installIosDeviceApp as { appPath: string };
    expect(existsSync(installed.appPath)).toBe(false);
  });

  test('a signing exception removes the install copy and releases build ownership', async () => {
    reserve();
    process.env.STIM_TMPDIR = join(tmpHome, 'temporary-copies');
    const copied: string[] = [];
    const released: string[] = [];
    await expect(
      run(
        { device: true },
        {
          ...connected(),
          getConcurrencyLimits: () => ({ maxBuilds: 1, maxDevices: 0 }),
          acquireBuildSlot: async () => ({ acquired: true, path: '/slot', index: 0, slot: { pid: process.pid } }),
          releaseBuildLock: () => {
            released.push('lock');
            return true;
          },
          releaseBuildSlot: () => {
            released.push('slot');
            return true;
          },
          sealAppForDevice: ({ appPath }) => {
            copied.push(appPath);
            expect(existsSync(appPath)).toBe(true);
            throw new Error('signing threw');
          },
        },
      ),
    ).rejects.toThrow('signing threw');
    expect(copied).toHaveLength(1);
    expect(existsSync(copied[0]!)).toBe(false);
    expect(existsSync(join(root, 'build', 'Fixture.app'))).toBe(true);
    expect(released).toEqual(['lock', 'slot']);
  });

  test('an unavailable fingerprint after pods still seals and installs the device app', async () => {
    reserve();
    let fingerprintCalls = 0;
    const { calls, exitCode, logs } = await run(
      { device: true, json: true },
      {
        ...connected(),
        readPodState: () => ({ hasPodfile: true, lockText: 'A', manifestText: 'B' }),
        fingerprint: async () => (fingerprintCalls++ === 0 ? iosFingerprint(FINGERPRINT) : { uncertain: 'fixture' }),
      },
    );
    expect(exitCode).toBeNull();
    expect(calls.order.includes('storeBuild')).toBe(false);
    expect(calls.order.includes('sealAppForDevice')).toBe(true);
    expect(calls.order.includes('installIosDeviceApp')).toBe(true);
    expect(calls.order.indexOf('sealAppForDevice')).toBeLessThan(calls.order.indexOf('installIosDeviceApp'));
    expect(parseFirst(logs).fingerprint).toBeNull();
    expect(parseFirst(logs).launched).toBe(true);
  });

  test('a malformed ios.lanHost refuses the run before the phone is looked for', async () => {
    reserve();
    const { errs, exitCode, calls } = await run(
      { device: true },
      { ...connected(), resolveSettings: () => ({ ios: { lanHost: 'http://192.168.1.42' } }) },
    );
    expect(exitCode).toBe(1);
    expect(errs.join('\n')).toMatch(/STIM_BAD_ARG/);
    expect(errs.join('\n')).toMatch(/Invalid ios\.lanHost/);
    expect(calls.order.includes('fingerprint')).toBe(false);
  });

  test('a device run never touches the Expo provider, in either direction', async () => {
    reserve();
    let loadProjectProviderCalls = 0;
    let resolveRemoteCalls = 0;
    let uploadCalls = 0;
    const { calls, errs } = await run(
      { device: true, configuration: 'Release' },
      {
        ...connected(),
        detectIsExpo: () => true,
        loadProjectProvider: async () => {
          loadProjectProviderCalls += 1;
          return { provider: { easCli: '/fixture/eas' }, name: 'eas' };
        },
        resolveRemote: async () => {
          resolveRemoteCalls += 1;
          return { appPath: join(root, 'downloaded', 'Fixture.app') };
        },
        uploadRemote: async () => {
          uploadCalls += 1;
          return { uploaded: true };
        },
      },
    );
    expect(loadProjectProviderCalls).toBe(0);
    expect(resolveRemoteCalls).toBe(0);
    expect(uploadCalls).toBe(0);
    expect(calls.order.includes('buildIos')).toBe(true);
    expect((calls.args.storeBuild as { key: string }).key).toBe(`${FINGERPRINT}-release-device`);
    expect(errs.join('\n')).not.toMatch(/local-tier only/);
  });

  test('a device run never loads the build-cache provider, for the read or the upload', async () => {
    reserve();
    let loads = 0;
    const { calls, errs } = await run(
      { device: true },
      {
        ...connected(),
        resolveCacheProviderConfig: () => ({ provider: './cache.cjs', options: {}, baseDir: root }),
        loadCacheProvider: async () => {
          loads += 1;
          return { name: './cache.cjs', provider: { builds: {} } };
        },
      },
    );
    expect(loads).toBe(0);
    expect(calls.order.filter((c) => ['resolveBuild', 'storeBuild'].includes(c))).toEqual([
      'resolveBuild',
      'storeBuild',
    ]);
    expect(errs.filter((line) => line.includes('local-tier only'))).toHaveLength(1);
  });

  test('a device run with no provider configured says nothing about providers', async () => {
    reserve();
    const { errs } = await run({ device: true }, connected());
    expect(errs.join('\n')).not.toMatch(/local-tier only/);
    expect(errs.join('\n')).not.toMatch(/provider/);
  });

  test('a cached device app installs without building, and the cache entry is not the copy', async () => {
    reserve();
    const cached = join(root, 'cached', 'Fixture.app');
    mkdirSync(cached, { recursive: true });
    const { calls, exitCode } = await run({ device: true }, { ...connected(), resolveBuild: () => cached });
    expect(exitCode).toBe(null);
    expect(calls.order.includes('buildIos')).toBe(false);
    const sealed = calls.args.sealAppForDevice as { appPath: string };
    expect(sealed.appPath).not.toBe(cached);
    expect(existsSync(join(cached, 'ip.txt'))).toBe(false);
    expect(calls.order.includes('installIosDeviceApp')).toBe(true);
  });

  test('the same providers ARE consulted without --device, so the gate is not vacuous', async () => {
    reserve();
    let loadProjectProviderCalls = 0;
    let resolveRemoteCalls = 0;
    await run(
      {},
      {
        detectIsExpo: () => true,
        loadProjectProvider: async () => {
          loadProjectProviderCalls += 1;
          return { provider: { easCli: '/fixture/eas' }, name: 'eas' };
        },
        resolveRemote: async () => {
          resolveRemoteCalls += 1;
          return null;
        },
      },
    );
    expect(loadProjectProviderCalls).toBe(1);
    expect(resolveRemoteCalls).toBe(1);

    let loads = 0;
    await run(
      {},
      {
        resolveCacheProviderConfig: () => ({ provider: './cache.cjs', options: {}, baseDir: root }),
        loadCacheProvider: async () => {
          loads += 1;
          return { none: true };
        },
      },
    );
    expect(loads).toBeGreaterThan(0);
  });

  test('a device release cache hit is refused and rebuilt, so no builder JS reaches the phone', async () => {
    reserve();
    let swaps = 0;
    const { calls, errs } = await run(
      { device: true, configuration: 'Release' },
      {
        ...connected(),
        resolveBuild: () => join(root, 'cached', 'Fixture.app'),
        swapJsBundle: async () => {
          swaps += 1;
          return { ok: true, appPath: join(root, 'js-swap', 'Fixture.app'), tmpDir: null, hermes: true, durationMs: 1 };
        },
      },
    );
    expect(swaps).toBe(0);
    expect(calls.order.includes('buildIos')).toBe(true);
    expect(calls.order.includes('installIosApp')).toBe(false);
    expect(calls.order.includes('installIosDeviceApp')).toBe(true);
    expect(errs.join('\n')).toMatch(/carries its builder's JS[\s\S]*building fresh instead/);
  });

  test('a release device run proves the launch with a device process, never a host pid', async () => {
    reserve();
    const { calls, logs } = await run({ device: true, configuration: 'Release', json: true }, connected());
    expect(calls.order.includes('verifyReleaseLaunch')).toBe(false);
    const verified = calls.args.verifyIosDeviceReleaseLaunch as Record<string, unknown>;
    expect(verified.udid).toBe(PHONE);
    expect(verified.appName).toBe('Fixture');
    const facts = parseFirst(logs);
    expect(facts.launched).toBe(true);
    expect(facts.metroPort).toBe(null);
    const collector = calls.args.replaceCollector as Record<string, unknown>;
    expect(collector.payloadUrl).toBe(null);
  });

  test('a phone is used, never recorded: no device claim survives a full install and launch', async () => {
    reserve();
    const { exitCode } = await run({ device: true }, connected());
    expect(exitCode).toBe(null);
    expect(getProject(root)?.deviceUdid ?? null).toBe(null);
    expect(getProject(root)?.deviceName ?? null).toBe(null);
  });

  test('an install refusal keeps its remedy, and a signer conflict is reported as a data loss', async () => {
    reserve();
    const refused = await run(
      { device: true },
      {
        ...connected(),
        installIosDeviceApp: () => ({
          failed: true,
          code: 'STIM_INSTALL_FAILED',
          reason: 'devicectl could not install the app: the device is locked',
          remedy: 'Unlock the phone and keep it awake, then run the command again.',
        }),
      },
    );
    expect(refused.exitCode).toBe(1);
    expect(refused.errs.join('\n')).toMatch(/STIM_INSTALL_FAILED/);
    expect(refused.errs.join('\n')).toMatch(/Unlock the phone/);
    expect(refused.calls.order.includes('replaceCollector')).toBe(false);

    const retried = await run(
      { device: true },
      {
        ...connected(),
        installIosDeviceApp: (args) => ({
          ok: true,
          appPath: args.appPath,
          uninstalled: true,
          note: 'com.example.app was already installed on the phone under a different team, so it was uninstalled (its data went with it) before this app could be installed',
        }),
      },
    );
    expect(retried.exitCode).toBe(null);
    expect(retried.errs.join('\n')).toMatch(/its data went with it/);
  });

  test('a runtime phone launch refusal cannot pass readiness from an already live process', async () => {
    const { logs, exitCode, calls } = await run(
      { device: true, configuration: 'Release', json: true },
      {
        ...connected(),
        runtimePlan: {
          ...iosProcessRuntime(async () => ({ ok: true, prepared: { metroPort: null } })),
          launch: async () => ({ failed: true, code: 'STIM_LAUNCH_FAILED', reason: 'The runtime refused to launch.' }),
        },
      },
    );
    expect(exitCode).toBe(1);
    expect(logs).toHaveLength(1);
    expect(parseFirst(logs)).toMatchObject({ code: 'STIM_LAUNCH_FAILED', message: 'The runtime refused to launch.' });
    expect(calls.order).not.toContain('verifyLaunch');
    expect(calls.order).not.toContain('verifyIosDeviceReleaseLaunch');
  });

  test('a launch the phone refuses fails with the trust remedy and the devicectl evidence', async () => {
    reserve();
    const { errs, exitCode, logs, calls } = await run(
      { device: true, json: true },
      {
        ...connected(),
        awaitIosDeviceLaunch: async () => ({
          failed: true,
          reason: 'devicectl could not keep com.example.app running on the phone.',
          remedy:
            "The phone has not trusted this build's developer certificate. On the phone open Settings > General > VPN & Device Management, tap the developer profile under DEVELOPER APP, tap Trust, then run the command again.",
          lines: ['ERROR: FBSOpenApplicationErrorDomain error 3 (Security)'],
        }),
      },
    );
    expect(exitCode).toBe(1);
    expect(errs.join('\n')).toMatch(/STIM_LAUNCH_FAILED/);
    expect(errs.join('\n')).toMatch(/VPN & Device Management/);
    expect(errs.join('\n')).toMatch(/FBSOpenApplicationErrorDomain error 3/);
    expect(logs).toHaveLength(1);
    expect(parseFirst(logs)).toMatchObject({
      code: 'STIM_LAUNCH_FAILED',
      message: 'devicectl could not keep com.example.app running on the phone.',
      remedy: expect.stringContaining('VPN & Device Management'),
    });
    expect(calls.order).not.toContain('verifyLaunch');
    expect(calls.order).not.toContain('verifyIosDeviceReleaseLaunch');
  });

  test('no LAN address refuses before the build, and names the shared network', async () => {
    reserve();
    const { errs, exitCode, calls } = await run({ device: true }, { ...connected(), hostLanCandidates: () => [] });
    expect(exitCode).toBe(1);
    expect(errs.join('\n')).toMatch(/STIM_NO_LAN_ADDRESS/);
    expect(errs.join('\n')).toMatch(/Join a Wi-Fi or Ethernet network/);
    expect(calls.order.includes('fingerprint')).toBe(false);
  });

  test('a LAN origin that is not this workspace Metro refuses before the build', async () => {
    reserve();
    const { errs, exitCode, calls } = await run(
      { device: true },
      {
        ...connected(),
        ensureLanReachable: async () => ({
          failed: 'http://192.168.1.5:8082 answered 200, but the request never reached THIS workspace Metro.',
          remedy: '`stim start` prints the port it reserved.',
        }),
      },
    );
    expect(exitCode).toBe(1);
    expect(errs.join('\n')).toMatch(/STIM_LAN_METRO_UNREACHABLE/);
    expect(calls.order.includes('fingerprint')).toBe(false);
  });

  test('ios.lanHost pins the address written into ip.txt and gated', async () => {
    reserve();
    let sealedIpTxt: string | null = null;
    const { calls, errs } = await run(
      { device: true },
      {
        ...connected(),
        resolveSettings: () => ({ ios: { lanHost: '10.0.0.9' } }),
        sealAppForDevice: (args) => {
          sealedIpTxt = readFileSync(join(args.appPath, 'ip.txt'), 'utf-8');
          return { ok: true as const, identity: IDENTITY, mode: 'preserve-metadata' as const };
        },
      },
    );
    const gate = calls.args.ensureLanReachable as Record<string, unknown>;
    expect(gate.origin).toBe('http://10.0.0.9:8082');
    expect(sealedIpTxt).toBe('10.0.0.9:8082\n');
    expect(errs.join('\n')).toMatch(/lan\s+http:\/\/10\.0\.0\.9:8082 \(ios\.lanHost\)/);
  });

  test('a refused signing gate on a fresh build exits on its own code instead of building again', async () => {
    reserve();
    let builds = 0;
    const { errs, exitCode } = await run(
      { device: true },
      {
        ...connected(),
        buildIos: async () => {
          builds += 1;
          return makeIosBuildSuccess({
            appPath: join(root, 'build', 'Fixture.app'),
            bundleId: 'com.example.app',
            durationMs: 1000,
          });
        },
        sealAppForDevice: () => ({
          ok: false as const,
          code: 'STIM_PROFILE_MISMATCH',
          reason: 'The development profile lists 1 device and this phone is not one of them.',
          remedy: 'Register the UDID at developer.apple.com, regenerate the profile, then build once from Xcode.',
          lastLines: [],
        }),
      },
    );
    expect(builds).toBe(1);
    expect(exitCode).toBe(1);
    expect(errs.join('\n')).toMatch(/STIM_PROFILE_MISMATCH/);
    expect(errs.join('\n')).toMatch(/developer\.apple\.com/);
  });

  test('a refused signing gate on a CACHED app falls back to a full build', async () => {
    reserve();
    let seals = 0;
    const cached = join(root, 'cached', 'Fixture.app');
    mkdirSync(cached, { recursive: true });
    const { calls, errs, exitCode } = await run(
      { device: true },
      {
        ...connected(),
        resolveBuild: () => cached,
        sealAppForDevice: (args) => {
          seals += 1;
          if (seals === 1) {
            return {
              ok: false as const,
              code: 'STIM_NO_SIGNING_IDENTITY',
              reason: 'The app was signed by "Apple Development: Someone Else", which is not in this keychain.',
              remedy: 'Open Xcode > Settings > Accounts and download your certificates.',
              lastLines: [],
            };
          }
          return { ok: true as const, identity: IDENTITY, mode: 'preserve-metadata' as const, appPath: args.appPath };
        },
      },
    );
    expect(exitCode).toBe(null);
    expect(calls.order.includes('buildIos')).toBe(true);
    expect(errs.join('\n')).toMatch(/not in this keychain[\s\S]*building fresh instead/);
  });

  // The install path routes on the dev-client scheme, so the remedy has to as
  // well: an Expo project without expo-dev-client takes ip.txt and needs the
  // stale-fallback warning, not the server picker.
  // The LAN gate fetches the bundle URL from the HOST, which lands in the same
  // Metro timeline verifyLaunch reads. If the launch window opened before that
  // fetch, the gate's own record would prove the phone had launched.
  test('the launch window opens after the LAN gate and after the install', async () => {
    reserve();
    let clock = 1_000_000;
    let gatedAt = 0;
    let installedAt = 0;
    const { calls } = await run(
      { device: true },
      {
        ...connected(),
        now: () => (clock += 1000),
        ensureLanReachable: async () => {
          gatedAt = clock;
          return { ok: true as const };
        },
        installIosDeviceApp: (args) => {
          installedAt = clock;
          return { ok: true, appPath: args.appPath };
        },
      },
    );
    const since = Number((calls.args.verifyLaunch as { since?: unknown }).since);
    expect(gatedAt).toBeGreaterThan(0);
    expect(installedAt).toBeGreaterThan(gatedAt);
    expect(since).toBeGreaterThan(installedAt);
  });

  test('an Expo app WITHOUT a dev client gets the bare remedy, not the picker', async () => {
    reserve();
    const { errs, calls } = await run(
      { device: true },
      {
        ...connected(),
        detectIsExpo: () => true,
        devClientScheme: () => undefined,
        verifyLaunch: async () => ({ verified: false, timedOut: true, waitedMs: 20000 }),
      },
    );
    const out = errs.join('\n');
    expect(calls.order.includes('sealAppForDevice')).toBe(true);
    expect(out).toMatch(/carries the JS bundle baked in/);
    expect(out).not.toMatch(/DEVELOPMENT SERVERS picker/);
    expect(out).not.toMatch(/Retry the deep link/);
  });

  test('a dev-client app gets the picker and the deep-link retry, not the bare warning', async () => {
    reserve();
    const { errs } = await run(
      { device: true },
      {
        ...connected(),
        detectIsExpo: () => true,
        devClientScheme: () => 'com.example.app',
        verifyLaunch: async () => ({ verified: false, timedOut: true, waitedMs: 20000 }),
      },
    );
    const out = errs.join('\n');
    expect(out).toMatch(/DEVELOPMENT SERVERS picker/);
    expect(out).toMatch(/Retry the deep link: xcrun devicectl device process launch/);
    expect(out).not.toMatch(/carries the JS bundle baked in/);
  });

  test('the unverified remedy names all three causes the LAN gate cannot tell apart', async () => {
    reserve();
    const { errs } = await run(
      { device: true },
      { ...connected(), verifyLaunch: async () => ({ verified: false, timedOut: true, waitedMs: 20000 }) },
    );
    const out = errs.join('\n');
    expect(out).toMatch(/UNVERIFIED/);
    expect(out).toMatch(/Local Network/);
    expect(out).toMatch(/same Wi-Fi SSID/);
    expect(out).toMatch(/socketfilterfw --getglobalstate/);
    expect(out).toMatch(/ios\.lanHost/);
    expect(out).toMatch(/carries the JS bundle baked in/);
  });

  function writeLocalNetworkDeviceLog(pid = DEVICE_PID) {
    const dir = workspaceLogsDir(root);
    mkdirSync(dir, { recursive: true });
    const lines = readFileSync(new URL('./fixtures/ios-device/local-network-pending.txt', import.meta.url), 'utf-8')
      .split('\n')
      .filter((line) => line.trim().length > 0)
      .map((msg) =>
        JSON.stringify({ ts: Date.now() + 60_000, src: 'device', level: 'info', msg, proc: `Fixture(${pid})` }),
      );
    writeFileSync(join(dir, 'device.ndjson'), `${lines.join('\n')}\n`);
  }

  test('a dev-client launch with the Local Network signature gets the routed remedy', async () => {
    reserve();
    writeLocalNetworkDeviceLog();
    const { errs } = await run(
      { device: true },
      {
        ...connected(),
        detectIsExpo: () => true,
        devClientScheme: () => 'com.example.app',
        verifyLaunch: async () => ({ verified: false, timedOut: true, waitedMs: 20000 }),
      },
    );
    const out = errs.join('\n');
    expect(out).toMatch(/THE PHONE'S LOCAL NETWORK PERMISSION IS NOT GRANTED/);
    expect(out).toContain('unsatisfied (Local network prohibited)');
    expect(out).toMatch(/unanswered OR was answered Don't Allow earlier/);
    expect(out).toMatch(/If the FIRST `alert get` already finds no alert/);
    expect(out).toContain(`agent-device press 'label="Close"' --platform ios --udid ${PHONE}`);
    expect(out).toContain(`agent-device alert get --platform ios --udid ${PHONE}`);
    expect(out).toContain(`agent-device alert accept --platform ios --udid ${PHONE}`);
    expect(out).toContain(`agent-device snapshot -i --platform ios --udid ${PHONE}`);
    expect(out).toContain(`agent-device press 'label="Reload"' --platform ios --udid ${PHONE}`);
    expect(out).toMatch(/--terminate-existing --payload-url/);
    expect(out).toMatch(/`stim logs --source device` stops for the rest of this run/);
    expect(out).toMatch(/`agent-device metro reload` does NOT recover either screen/);
    expect(out).not.toMatch(/same Wi-Fi SSID/);
    expect(out).not.toMatch(/socketfilterfw/);
  });

  test('a bare launch with the same signature gets the RedBox and the ip.txt relaunch', async () => {
    reserve();
    writeLocalNetworkDeviceLog();
    const { errs } = await run(
      { device: true },
      {
        ...connected(),
        detectIsExpo: () => true,
        devClientScheme: () => undefined,
        verifyLaunch: async () => ({ verified: false, timedOut: true, waitedMs: 20000 }),
      },
    );
    const out = errs.join('\n');
    expect(out).toMatch(/THE PHONE'S LOCAL NETWORK PERMISSION IS NOT GRANTED/);
    expect(out).toContain(`agent-device alert accept --platform ios --udid ${PHONE}`);
    expect(out).toMatch(/Could not connect to development server/);
    expect(out).toMatch(/NOT VERIFIED ON HARDWARE/);
    expect(out).toMatch(/re-reads ip\.txt/);
    expect(out).not.toMatch(/--payload-url/);
    expect(out).not.toMatch(/label="Reload"/);
  });

  test('a device log from another process leaves the network list in place', async () => {
    reserve();
    writeLocalNetworkDeviceLog(DEVICE_PID + 1);
    const { errs } = await run(
      { device: true },
      { ...connected(), verifyLaunch: async () => ({ verified: false, timedOut: true, waitedMs: 20000 }) },
    );
    const out = errs.join('\n');
    expect(out).not.toMatch(/LOCAL NETWORK PERMISSION IS NOT GRANTED/);
    expect(out).toMatch(/socketfilterfw --getglobalstate/);
    expect(out).toMatch(/cannot be PRE-granted from this Mac/);
    expect(out).toMatch(/agent-device alert get, then agent-device alert accept/);
  });

  test('a malformed ios.signingIdentitySha1 refuses the same way', async () => {
    reserve();
    const { errs, exitCode } = await run(
      { device: true },
      { ...connected(), resolveSettings: () => ({ ios: { signingIdentitySha1: 'ABCDEF' } }) },
    );
    expect(exitCode).toBe(1);
    expect(errs.join('\n')).toMatch(/Invalid ios\.signingIdentitySha1/);
  });
});

describe('ios --device: the lease on the phone', () => {
  const PHONE = '00008030-001A2B3C4D5E802E';
  const OTHER_ROOT = '/worktree/theirs';

  beforeEach(() => {
    mkdirSync(join(root, 'build', 'Fixture.app'), { recursive: true });
  });

  function connected() {
    return {
      listIosDevices: () => [
        {
          udid: PHONE,
          name: 'Test Phone',
          bootState: 'booted',
          developerModeStatus: 'enabled',
          pairingState: 'paired',
          transportType: 'wired',
        },
      ],
    };
  }

  function fakeLease(over: Partial<RunLease> = {}) {
    const raises: number[] = [];
    const released: number[] = [];
    const lease: RunLease = {
      kind: 'run',
      expiresAt: '2026-09-02T12:05:00.000Z',
      lost: false,
      raise: (boundMs: number) => {
        raises.push(boundMs);
        return { ok: true, holder: root, expiresAt: lease.expiresAt };
      },
      release: () => {
        released.push(1);
      },
      facts: () => ({ kind: 'run', expiresAt: lease.expiresAt as string }),
      ...over,
    };
    return { lease, raises, released };
  }

  function leaseDeps(lease: RunLease, acquired: Record<string, unknown> = {}) {
    return {
      ...connected(),
      acquireRunLease: async () => ({ status: 'leased', kind: 'run', expiresAt: lease.expiresAt, ...acquired }),
      runLease: () => lease,
    };
  }

  test('a successful device run reports the lease it held, and a simulator run reports none', async () => {
    reserve();
    const { lease } = fakeLease();
    const { logs, exitCode } = await run({ device: true, json: true }, leaseDeps(lease));
    expect(exitCode).toBe(null);
    expect(parseFirst(logs).lease).toEqual({ kind: 'run', expiresAt: lease.expiresAt });

    const sim = await run({ json: true });
    expect(parseFirst(sim.logs)).not.toHaveProperty('lease');
  });

  test('waits for device lease release before returning', async () => {
    reserve();
    let acknowledge!: () => void;
    let started!: () => void;
    const releasing = new Promise<void>((resolve) => {
      acknowledge = resolve;
    });
    const releaseStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const { lease } = fakeLease({
      release: () => {
        started();
        return releasing;
      },
    });
    let finished = false;
    const result = run({ device: true }, leaseDeps(lease)).then((value) => {
      finished = true;
      return value;
    });
    await releaseStarted;
    expect(finished).toBe(false);
    acknowledge();
    expect((await result).exitCode).toBe(null);
  });

  test('every device step raises the lease to its own bound, in order', async () => {
    reserve();
    const { lease, raises } = fakeLease();
    await run({ device: true }, leaseDeps(lease));
    expect(raises).toEqual([DEVICECTL_INSTALL_TIMEOUT_MS, 2000 + LAUNCH_PROBE_TIMEOUT_MS, DEBUG_VERIFY_STEP_MS]);
  });

  test.each([
    ['named by UDID', PHONE],
    ['picked from the pool', true],
  ])('a Wi-Fi phone %s says so once and gets the Wi-Fi bounds for install and launch', async (_how, device) => {
    reserve();
    const { lease, raises } = fakeLease();
    let installBoundMs: unknown = null;
    const [phone] = await connected().listIosDevices();
    const wireless = [{ ...phone!, transportType: 'localNetwork' }];
    const { errs, exitCode, calls } = await run(
      { device },
      {
        ...leaseDeps(lease),
        listIosDevices: () => wireless,
        acquireRunLease: async (args: { installBoundMs: number }) => {
          installBoundMs = args.installBoundMs;
          return { status: 'leased', kind: 'run', expiresAt: lease.expiresAt };
        },
      },
    );
    expect(exitCode).toBe(null);
    expect(errs.filter((line) => line.includes('paired over Wi-Fi'))).toHaveLength(1);
    expect(installBoundMs).toBe(WIRELESS_INSTALL_TIMEOUT_MS);
    expect(raises.slice(0, 2)).toEqual([WIRELESS_INSTALL_TIMEOUT_MS, 2000 + WIRELESS_LAUNCH_PROBE_TIMEOUT_MS]);
    expect(calls.args.installIosDeviceApp).toMatchObject({ wireless: true });
    expect(calls.args.awaitIosDeviceLaunch).toMatchObject({ wireless: true });
  });

  test('a phone that moves from the cable to Wi-Fi during the build gets the Wi-Fi bounds at install', async () => {
    reserve();
    const { lease, raises } = fakeLease();
    const [phone] = await connected().listIosDevices();
    let listings = 0;
    const { errs, calls } = await run(
      { device: PHONE },
      {
        ...leaseDeps(lease),
        listIosDevices: () => [{ ...phone!, transportType: ++listings === 1 ? 'wired' : 'localNetwork' }],
      },
    );
    expect(errs.filter((line) => line.includes('paired over Wi-Fi'))).toHaveLength(1);
    expect(raises[0]).toBe(WIRELESS_INSTALL_TIMEOUT_MS);
    expect(calls.args.installIosDeviceApp).toMatchObject({ wireless: true });
  });

  test('the lease covers each step of a signer-conflict reinstall, not only the first install', async () => {
    reserve();
    const { lease, raises } = fakeLease();
    await run(
      { device: true },
      {
        ...leaseDeps(lease),
        installIosDeviceApp: (args: { appPath: string }, opts?: { beforeStep?: () => void }) => {
          opts?.beforeStep?.();
          opts?.beforeStep?.();
          return { ok: true, appPath: args.appPath, uninstalled: true, note: 'reinstalled' };
        },
      },
    );
    expect(raises.slice(0, 3)).toEqual([
      DEVICECTL_INSTALL_TIMEOUT_MS,
      DEVICECTL_INSTALL_TIMEOUT_MS,
      DEVICECTL_INSTALL_TIMEOUT_MS,
    ]);
  });

  test('a release build raises for the release probe instead of the bundle deadline', async () => {
    reserve();
    const { lease, raises } = fakeLease();
    await run({ device: true, configuration: 'Release' }, leaseDeps(lease));
    expect(raises.at(-1)).toBe(RELEASE_VERIFY_WAIT_MS);
  });

  test('the lease is released on success, on failure, and on an exception', async () => {
    reserve();
    const ok = fakeLease();
    await run({ device: true }, leaseDeps(ok.lease));
    expect(ok.released).toHaveLength(1);

    const failed = fakeLease();
    const failure = await run(
      { device: true },
      {
        ...leaseDeps(failed.lease),
        installIosDeviceApp: () => ({ failed: true, reason: 'devicectl said no' }),
      },
    );
    expect(failure.exitCode).toBe(1);
    expect(failed.released).toHaveLength(1);

    const threw = fakeLease();
    await expect(
      run(
        { device: true },
        {
          ...leaseDeps(threw.lease),
          replaceCollector: () => {
            throw new Error('the collector blew up');
          },
        },
      ),
    ).rejects.toThrow(/collector blew up/);
    expect(threw.released).toHaveLength(1);
  });

  test('a lease lost before the install refuses with STIM_DEVICE_LOST and installs nothing', async () => {
    reserve();
    const { lease } = fakeLease({
      raise: () => ({ ok: false, holder: OTHER_ROOT, expiresAt: '2026-09-02T12:30:00.000Z' }),
      facts: () => null,
    });
    const { errs, logs, exitCode, calls } = await run({ device: true, json: true }, leaseDeps(lease));

    expect(exitCode).toBe(1);
    expect(errs.join('\n')).toMatch(/STIM_DEVICE_LOST/);
    expect(errs.join('\n')).toMatch(new RegExp(`${OTHER_ROOT} took this device's lease`));
    expect(calls.order.includes('installIosDeviceApp')).toBe(false);
    expect(parseFirst(logs).lease).toBe(null);
  });

  test('a lease lost after the install warns once and finishes with lease null', async () => {
    reserve();
    let raised = 0;
    const { lease } = fakeLease({
      raise: () => {
        raised += 1;
        return raised === 1
          ? { ok: true, holder: root, expiresAt: '2026-09-02T12:05:00.000Z' }
          : { ok: false, holder: OTHER_ROOT, expiresAt: null };
      },
      facts: () => null,
    });
    const { errs, logs, exitCode, calls } = await run({ device: true, json: true }, leaseDeps(lease));

    expect(exitCode).toBe(null);
    expect(calls.order.includes('installIosDeviceApp')).toBe(true);
    const warnings = errs.filter((line) => line.includes('took this device'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/The app is already installed, so this run continues without one/);
    expect(parseFirst(logs).lease).toBe(null);
  });

  test('a device another workspace leases refuses with the holder in the JSON', async () => {
    reserve();
    const taken = takeLease({
      root: OTHER_ROOT,
      platform: 'ios',
      id: PHONE,
      deviceName: 'Test Phone',
      kind: 'declared',
    });
    assert(taken.status === 'taken');
    const { errs, logs, exitCode, calls } = await run({ device: true, json: true, wait: '0' }, connected());

    expect(exitCode).toBe(1);
    expect(errs.join('\n')).toMatch(/STIM_DEVICE_BUSY/);
    expect(calls.order.includes('installIosDeviceApp')).toBe(false);
    expect(parseFirst(logs).lease).toEqual({
      platform: 'ios',
      id: PHONE,
      deviceName: 'Test Phone',
      holder: OTHER_ROOT,
      expiresAt: taken.lease.expiresAt,
    });
  });

  test('--no-wait installs on a leased phone without taking one', async () => {
    reserve();
    takeLease({ root: OTHER_ROOT, platform: 'ios', id: PHONE, deviceName: 'Test Phone', kind: 'declared' });
    const { errs, logs, exitCode, calls } = await run({ device: true, json: true, wait: false }, connected());

    expect(exitCode).toBe(null);
    expect(calls.order.includes('installIosDeviceApp')).toBe(true);
    expect(errs.join('\n')).toMatch(/--no-wait: \/worktree\/theirs holds Test Phone/);
    expect(parseFirst(logs).lease).toBe(null);
    expect(listLeaseFiles()).toHaveLength(1);
  });

  test('a free phone is leased by the run and released at the end', async () => {
    reserve();
    const { exitCode, errs } = await run({ device: true }, connected());
    expect(exitCode).toBe(null);
    expect(errs.join('\n')).toMatch(new RegExp(`run lease on ${PHONE} until`));
    expect(listLeaseFiles()).toEqual([]);
  });

  test('an unusable wait value and both flags at once are STIM_BAD_ARG', async () => {
    reserve();
    const bad = await run({ device: true, wait: 'soon' }, connected());
    expect(bad.exitCode).toBe(1);
    expect(bad.errs.join('\n')).toMatch(/Invalid --wait value/);

    const argv = process.argv;
    process.argv = ['node', 'stim', 'ios', '--device', '--wait', '30', '--no-wait'];
    try {
      const both = await run({ device: true, wait: false }, connected());
      expect(both.exitCode).toBe(1);
      expect(both.errs.join('\n')).toMatch(/--wait and --no-wait ask for opposite things/);
    } finally {
      process.argv = argv;
    }
  });
});

describe('--simulator-app', () => {
  test.each(['xcode', 'siniulator', 'stim-desktop', 'none'])(
    'parses %s and passes it to preparation and boot',
    async (simulatorApp) => {
      reserve();
      const { calls, exitCode } = await run({ simulatorApp });
      expect(exitCode).toBe(null);
      expect(calls.args.ensureOwnedDevice).toMatchObject({ flags: { simulatorApp } });
      expect(calls.args.ensureBooted).toMatchObject({ simulatorApp });
    },
  );

  test.each(['unknown', ''])('refuses an invalid viewer %j before preparing a device', async (simulatorApp) => {
    reserve();
    const { calls, logs, exitCode } = await run({ simulatorApp, json: true });
    expect(exitCode).toBe(1);
    expect(parseFirst(logs)).toMatchObject({
      code: 'STIM_BAD_ARG',
      message: 'Invalid --simulator-app. Use "xcode", "siniulator", "stim-desktop", or "none".',
    });
    expect(calls.order).not.toContain('ensureOwnedDevice');
    expect(calls.order).not.toContain('buildIos');
  });

  test.each([
    { opts: { device: true }, settings: {} },
    { opts: { remote: 'eas' }, settings: {} },
    { opts: {}, settings: { ios: { remote: 'proxy' } } },
  ])('refuses a local viewer on nonlocal targets: %j', async ({ opts, settings }) => {
    reserve();
    const { calls, logs, exitCode } = await run(
      { ...opts, simulatorApp: 'siniulator', json: true },
      { resolveSettings: () => settings },
    );
    expect(exitCode).toBe(1);
    expect(parseFirst(logs)).toMatchObject({
      code: 'STIM_BAD_ARG',
      message: '--simulator-app only applies to a local owned iOS simulator.',
    });
    expect(calls.order).not.toContain('ensureOwnedDevice');
    expect(calls.order).not.toContain('buildIos');
  });
});

describe('the simulator model and runtime flags', () => {
  beforeEach(() => setExecutor(makeExecutor()));

  test.each([
    { opts: { remote: 'eas', runtime: '18.6' }, settings: {}, given: '--runtime' },
    {
      opts: { deviceType: 'iPhone 17 Pro', runtime: '18.6' },
      settings: { ios: { remote: 'proxy' } },
      given: '--device-type and --runtime',
    },
  ])('a remote run refuses $given before any remote work', async ({ opts, settings, given }) => {
    reserve();
    const { calls, logs, exitCode } = await run({ ...opts, json: true }, { resolveSettings: () => settings });
    expect(exitCode).toBe(1);
    const payload = parseFirst(logs);
    expect(payload.code).toBe('STIM_BAD_ARG');
    expect(payload.message).toMatch(new RegExp(`^${given} appl(y|ies) only to a local owned iOS simulator`));
    expect(calls.order).toEqual(['ensureWorkspaceStorage']);
  });

  test('--remote eas passes --device-type to the EAS context, and still refuses --runtime', async () => {
    const asked: unknown[] = [];
    reserve();
    await run(
      { remote: 'eas', deviceType: ' iPhone 17 Pro ', json: true },
      {
        resolveRemoteContext: (args: { deviceType?: unknown }) => {
          asked.push(args.deviceType);
          return { failed: 'stop here', remedy: '' };
        },
      },
    );
    expect(asked).toEqual(['iPhone 17 Pro']);

    reserve();
    const { logs, exitCode } = await run({ remote: 'eas', deviceType: 'iPhone 17 Pro', runtime: '18.6', json: true });
    expect(exitCode).toBe(1);
    expect(parseFirst(logs).message).toMatch(/^--runtime applies only to a local owned iOS simulator; the eas remote/);
  });

  test('ios.deviceType and ios.runtime settings do not block a remote run', async () => {
    expect(
      await deviceModelRefusal({
        deviceTypeFlag: undefined,
        runtimeFlag: undefined,
        deviceType: 'iPhone 17 Pro',
        runtime: '26.2',
        physical: false,
        remoteBackend: 'eas',
        listRuntimes: () => {
          throw new Error('a remote run lists no local runtimes');
        },
      }),
    ).toBe(null);
  });

  test('resolveDeviceType and resolveRuntime put the flag over the setting', () => {
    const settings = { ios: { deviceType: 'iPhone 17 Pro', runtime: '26.2' } };
    expect(resolveDeviceType('iPad Pro 13-inch (M4)', settings)).toBe('iPad Pro 13-inch (M4)');
    expect(resolveRuntime('18.5', settings)).toBe('18.5');
    expect(resolveDeviceType(null, settings)).toBe('iPhone 17 Pro');
    expect(resolveRuntime(null, settings)).toBe('26.2');
    expect(resolveDeviceType('  ', settings)).toBe('iPhone 17 Pro');
    expect(resolveRuntime('  ', settings)).toBe('26.2');
    expect(resolveDeviceType(null, {})).toBe(null);
    expect(resolveRuntime(null, null)).toBe(null);
  });

  test('the flags reach the engine and override the settings for that invocation', async () => {
    reserve();
    const settings = { ios: { deviceType: 'iPhone 17 Pro', runtime: '18.5' } };
    const fromSetting = await run({}, { resolveSettings: () => settings });
    expect(fromSetting.calls.args['ensureOwnedDevice']).toMatchObject({
      flags: { deviceType: 'iPhone 17 Pro', runtime: '18.5', runtimeFlag: null },
    });
    const fromFlag = await run(
      { deviceType: 'iPad Pro 13-inch (M4)', runtime: '26.5' },
      { resolveSettings: () => settings },
    );
    expect(fromFlag.calls.args['ensureOwnedDevice']).toMatchObject({
      flags: { deviceType: 'iPad Pro 13-inch (M4)', runtime: '26.5', runtimeFlag: '26.5' },
    });
    const neither = await run({});
    expect(neither.calls.args['ensureOwnedDevice']).toMatchObject({ flags: { deviceType: null, runtime: null } });
  });

  test('a device type no installed runtime can create refuses with STIM_BAD_ARG, before anything is created', async () => {
    reserve();
    const { exitCode, logs, errs, calls } = await run({ deviceType: 'iPad Pro 99-inch', json: true });
    expect(exitCode).toBe(1);
    const payload = parseFirst(logs);
    expect(payload.code).toBe('STIM_BAD_ARG');
    expect(payload.message).toMatch(
      /No device type named "iPad Pro 99-inch" can be created on any installed simulator runtime/,
    );
    expect(payload.message).toMatch(/iPhone 17 Pro, iPad Pro 13-inch \(M4\)/);
    expect(payload.remedy).toMatch(/--device-type/);
    expect(calls.order.includes('ensureOwnedDevice')).toBeFalsy();
    expect(calls.order.includes('buildIos')).toBeFalsy();
    expect(errs.join('\n')).toMatch(/STIM_BAD_ARG/);
  });

  test('a name simctl lists but no runtime supports is refused here, not left to fail at creation', async () => {
    reserve();
    const { exitCode, logs, calls } = await run({ deviceType: 'Apple Vision Pro', json: true });
    expect(exitCode).toBe(1);
    expect(parseFirst(logs).code).toBe('STIM_BAD_ARG');
    expect(parseFirst(logs).message).not.toMatch(/Apple Vision Pro\./);
    expect(calls.order.includes('ensureOwnedDevice')).toBeFalsy();
  });

  test('a device-type and runtime pair no runtime offers is refused against that runtime alone', async () => {
    reserve();
    const { exitCode, logs, calls } = await run({
      deviceType: 'iPad Pro 13-inch (M4)',
      runtime: '18.5',
      json: true,
    });
    expect(exitCode).toBe(1);
    const payload = parseFirst(logs);
    expect(payload.code).toBe('STIM_BAD_ARG');
    expect(payload.message).toMatch(
      /No device type named "iPad Pro 13-inch \(M4\)" can be created on runtime 18\.5\. Device types runtime 18\.5 supports: iPhone 17 Pro\./,
    );
    expect(calls.order.includes('ensureOwnedDevice')).toBeFalsy();

    const ok = await run({ deviceType: 'iPad Pro 13-inch (M4)', runtime: '26.5', json: true });
    expect(ok.calls.order.includes('ensureOwnedDevice')).toBeTruthy();
  });

  test.each(['flag', 'setting'])(
    'runtime installation through %s happens before selector validation and continues the run',
    async (entry) => {
      reserve();
      let installed = false;
      const result = await run(
        { runtime: '26.5', installRuntime: entry === 'flag', json: true },
        {
          resolveSettings: () => ({ ios: { autoInstallRuntime: entry === 'setting' } }),
          ensureIosRuntime: async () => {
            installed = true;
            return { ok: true };
          },
          listIosRuntimes: async () =>
            installed
              ? [
                  {
                    identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-26-5',
                    version: '26.5',
                    name: 'iOS 26.5',
                    supportedDeviceTypes: [{ identifier: 'iphone', name: 'iPhone 17' }],
                  },
                ]
              : [],
        },
      );
      expect(installed).toBe(true);
      expect(result.exitCode).toBe(null);
      expect(result.calls.order).toContain('ensureOwnedDevice');
    },
  );

  test('runtime installation failure stops before any device or app build', async () => {
    reserve();
    const result = await run(
      { runtime: '26.5', installRuntime: true, json: true },
      {
        ensureIosRuntime: async () => ({
          ok: false,
          code: 'STIM_NO_DEVICE',
          message: 'Xcode cannot install that version',
          remedy: 'Choose an available version.',
        }),
      },
    );
    expect(result.exitCode).toBe(1);
    expect(parseFirst(result.logs).message).toContain('Xcode cannot install');
    expect(result.calls.order).not.toContain('ensureOwnedDevice');
    expect(result.calls.order).not.toContain('buildIos');
  });

  test('an unknown runtime refuses first, naming the installed versions', async () => {
    reserve();
    const { exitCode, logs, calls } = await run({ runtime: '99.9', json: true });
    expect(exitCode).toBe(1);
    const payload = parseFirst(logs);
    expect(payload.code).toBe('STIM_BAD_ARG');
    expect(payload.message).toMatch(
      /No installed simulator runtime matches "99\.9"\. Installed runtimes: 26\.5, 18\.5\./,
    );
    expect(calls.order.includes('ensureOwnedDevice')).toBeFalsy();

    const suffix = await run({ runtime: '5', json: true });
    expect(suffix.exitCode).toBe(1);
    expect(parseFirst(suffix.logs).message).toMatch(/No installed simulator runtime matches "5"/);
  });

  test('an unknown runtime set at the machine layer names that layer in the refusal', async () => {
    reserve();
    const { exitCode, logs } = await run(
      { json: true },
      {
        resolveSettings: () => ({ ios: { runtime: '99.9' } }),
        settingsLayers: () => [
          { scope: 'machine', file: '/home/.stim/config.json', settings: { ios: { runtime: '99.9' } } },
        ],
      },
    );
    expect(exitCode).toBe(1);
    const payload = parseFirst(logs);
    expect(payload.code).toBe('STIM_BAD_ARG');
    expect(payload.message).toMatch(
      /No installed simulator runtime matches "99\.9"\. Installed runtimes: 26\.5, 18\.5\. ios\.runtime is set at the machine layer\./,
    );
    expect(payload.remedy).toMatch(/stim settings set ios\.runtime <value> --scope machine/);
    expect(payload.remedy).toMatch(/stim settings unset ios\.runtime --scope machine/);
  });

  test('the --runtime flag overriding a bad machine value refuses without a layer note', async () => {
    reserve();
    const { exitCode, logs } = await run(
      { runtime: '99.9', json: true },
      {
        resolveSettings: () => ({ ios: { runtime: '26.5' } }),
        settingsLayers: () => [
          { scope: 'machine', file: '/home/.stim/config.json', settings: { ios: { runtime: '26.5' } } },
        ],
      },
    );
    expect(exitCode).toBe(1);
    const payload = parseFirst(logs);
    expect(payload.message).not.toMatch(/is set at the machine layer/);
  });

  test('a plain run with neither flag nor setting never spawns the runtime listing', async () => {
    reserve();
    let listed = 0;
    const { exitCode } = await run(
      {},
      {
        listIosRuntimes: () => {
          listed += 1;
          return RUNTIMES;
        },
      },
    );
    expect(exitCode).toBe(null);
    expect(listed).toBe(0);
  });

  test('an xcrun failure while listing is a structured refusal, not a stack trace', async () => {
    reserve();
    const { exitCode, logs, errs, calls } = await run(
      { deviceType: 'iPhone 17 Pro', json: true },
      {
        listIosRuntimes: () => {
          throw new Error('xcrun: error: unable to find utility "simctl"');
        },
      },
    );
    expect(exitCode).toBe(1);
    expect(logs.length).toBe(1);
    const payload = parseFirst(logs);
    expect(payload.code).toBe('STIM_NO_DEVICE');
    expect(payload.message).toMatch(/Could not read the installed simulator runtimes: xcrun: error/);
    expect(payload.remedy).toMatch(/stim doctor/);
    expect(calls.order.includes('ensureOwnedDevice')).toBeFalsy();
    expect(errs.join('\n')).not.toMatch(/at .*\(/);
  });

  test('a blank value is STIM_BAD_ARG on its own', async () => {
    reserve();
    const blankType = await run({ deviceType: '   ', json: true });
    expect(blankType.exitCode).toBe(1);
    expect(parseFirst(blankType.logs).code).toBe('STIM_BAD_ARG');
    expect(parseFirst(blankType.logs).message).toMatch(/--device-type was given an empty name/);
    const blankRuntime = await run({ runtime: '', json: true });
    expect(blankRuntime.exitCode).toBe(1);
    expect(parseFirst(blankRuntime.logs).message).toMatch(/--runtime was given an empty version/);
  });

  test('the --json payload reports the model and runtime the owned simulator actually has', async () => {
    reserve();
    const { logs } = await run(
      { json: true },
      {
        ensureOwnedDevice: async () => ({
          deviceUdid: UDID,
          deviceName: 'stim-fixture',
          owned: true,
          deviceType: 'iPad Pro 13-inch (M4)',
          runtime: '18.5',
        }),
      },
    );
    const payload = parseFirst(logs);
    expect(payload.deviceType).toBe('iPad Pro 13-inch (M4)');
    expect(payload.runtime).toBe('18.5');
  });

  test('a device Stim does not own reports both as null', async () => {
    reserve();
    const { logs } = await run({ json: true });
    const payload = parseFirst(logs);
    expect(payload.deviceType).toBe(null);
    expect(payload.runtime).toBe(null);
  });
});

describe('run statistics', () => {
  beforeEach(() => setExecutor(makeExecutor()));
  afterEach(() => resetExecutor());

  function recorder(result: RecordStatsResult = { recorded: true, note: null }) {
    const runs: Array<{ run: StatsRun; now: number }> = [];
    const recordStats = (statsRun: StatsRun, now: number) => {
      runs.push({ run: statsRun, now });
      return result;
    };
    return { runs, recordStats };
  }

  test('a successful run is recorded once, with its cache result and duration', async () => {
    reserve();
    const { runs, recordStats } = recorder();
    let clock = 1_700_000_000_000;
    const { exitCode } = await run({}, { recordStats, now: () => (clock += 1000) });

    expect(exitCode).toBe(null);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.run).toEqual({
      platform: 'ios',
      projectKey: realpathSync.native(root),
      failed: false,
      cacheHit: false,
      waitedForBuild: false,
      durationMs: expect.any(Number),
      coldBuildMs: 161000,
      placement: { decision: 'here', reason: 'no remote machine is paired', slotWaitMs: 0 },
      phases: expect.any(Object),
      deviceSetup: false,
    });
    expect((runs[0]?.run.durationMs as number) > 0).toBe(true);
    expect(runs[0]?.now).toBe(clock);
  });

  test('a compiling run with a paired remote machine records where it built and why', async () => {
    reserve();
    writeConfigSetting({ scope: 'machine' }, 'remote.machines', ['mini']);
    const credential = {
      machine: 'mini',
      transport: 'tailscale',
      address: 'mini.tail1.ts.net',
      deviceId: 'ab12',
      serverKey: 'KKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKA',
      state: 'approved',
      requestedAt: '2026-09-01T00:00:00.000Z',
    };
    writeFileSync(buildMachinesFile(), JSON.stringify({ version: 2, machines: [credential] }));
    process.env.STIM_REMOTE_BUILD = 'local';
    const { runs, recordStats } = recorder();
    try {
      await run({}, { recordStats });
    } finally {
      delete process.env.STIM_REMOTE_BUILD;
    }

    expect(runs[0]?.run.placement).toEqual({ decision: 'here', reason: '--remote-build local', slotWaitMs: 0 });
  });

  test('a failed iOS build cancels its parallel queued device and records the wait before returning', async () => {
    reserve();
    const runs: StatsRun[] = [];
    const recordStats = vi.fn<typeof recordRunStats>((statsRun) => {
      runs.push(statsRun);
      return { recorded: true, note: null };
    });
    let clock = Date.now();
    const { exitCode } = await run(
      {},
      {
        recordStats,
        ensureOwnedDevice: async ({ flags }) => {
          let queued!: () => void;
          const waiting = new Promise<void>((resolve) => {
            queued = resolve;
          });
          const policy = flags!.deviceSlotWait!;
          const done = withDeviceBootAdmission(
            { platform: 'ios', key: UDID },
            async () => {
              throw new Error('a failed build must not boot its queued device');
            },
            {
              ...policy,
              root,
              max: 1,
              now: () => clock,
              sources: { config: null, sims: [makeIosSim({ udid: 'other', name: 'stim-other', state: 'Booted' })] },
              waitingFor: (info) => {
                policy.waitingFor!(info);
                if (info) queued();
              },
            },
          );
          done.catch(() => {});
          await waiting;
          return { deviceUdid: UDID, owned: true, booting: { udid: UDID, done } };
        },
        ensureBooted: async ({ device }) => {
          await device!.booting!.done;
          return { ok: true, udid: UDID };
        },
        buildIos: async () => {
          clock += 3000;
          return makeIosBuildFailure({ code: 'STIM_BUILD_FAILED' });
        },
      },
    );
    expect(exitCode).toBe(1);
    expect(readClaimSet(join(tmpHome, 'device-waits')).live).toEqual([]);
    expect(runs[0]?.placement?.deviceSlotWaitMs).toBe(3000);
  });

  test('a compiling run without remote machines records its local placement and slot wait', async () => {
    reserve();
    const { runs, recordStats } = recorder();
    await run(
      {},
      {
        recordStats,
        getConcurrencyLimits: () => ({ maxBuilds: 1, maxDevices: 0 }),
        acquireBuildSlot: async () => ({ acquired: true, unlimited: true, slotWaitMs: 5000 }),
      },
    );

    expect(runs[0]?.run.placement).toEqual({
      decision: 'here',
      reason: 'no remote machine is paired',
      slotWaitMs: 5000,
    });
  });

  test('a run that starts booting its device is recorded as a device setup', async () => {
    reserve();
    const { runs, recordStats } = recorder();
    await run(
      {},
      {
        recordStats,
        ensureOwnedDevice: async () => ({
          deviceUdid: UDID,
          deviceName: 'stim-fixture',
          owned: true,
          booting: { udid: UDID, done: Promise.resolve({ ok: true, udid: UDID }) },
        }),
      },
    );

    expect(runs[0]?.run.deviceSetup).toBe(true);
  });

  test('the build phase and the pod install reach the record', async () => {
    reserve();
    const { runs, recordStats } = recorder();
    await run({}, { recordStats, readPodState: () => ({ hasPodfile: true, lockText: 'A', manifestText: 'B' }) });

    expect(runs[0]?.run.coldBuildMs).toBe(161000);
    expect(runs[0]?.run.podsMs).toBe(18000);
    expect(Object.keys(runs[0]?.run.phases ?? {})).toEqual([
      'prepare',
      'cache-lookup',
      'pods',
      'compile',
      'device',
      'install',
      'launch',
    ]);
  });

  test('a simulator run waits for its boot in device and installs in install', async () => {
    reserve();
    const phase = () => (readWorkspaceState(root)?.activeBuild as { phase?: unknown } | undefined)?.phase;
    let markBuilt!: () => void;
    const built = new Promise<void>((resolve) => (markBuilt = resolve));
    let waitPhase: unknown = null;
    let installPhase: unknown = null;
    const { exitCode } = await run(
      {},
      {
        buildIos: async () => {
          markBuilt();
          return makeIosBuildSuccess({
            appPath: join(root, 'build', 'Fixture.app'),
            bundleId: 'com.example.app',
            durationMs: 1,
          });
        },
        ensureBooted: async () => {
          await built;
          await vi.waitUntil(() => ['device', 'install'].includes(phase() as string));
          waitPhase = phase();
          return { ok: true, udid: UDID };
        },
        installIosApp: () => {
          installPhase = phase();
          return { ok: true };
        },
      },
    );
    expect(exitCode).toBeFalsy();
    expect(waitPhase).toBe('device');
    expect(installPhase).toBe('install');
  });

  test('a cache hit compiles nothing, so it carries no build duration', async () => {
    reserve();
    const { runs, recordStats } = recorder();
    await run({}, { recordStats, resolveBuild: (_platform, _key) => join(root, 'cached', 'Fixture.app') });

    expect(runs[0]?.run).not.toHaveProperty('coldBuildMs');
    expect(runs[0]?.run).not.toHaveProperty('podsMs');
  });

  test("the heartbeat is sized by this project's last cold build and last pod install", async () => {
    reserve();
    const seen: { build: unknown; pods: unknown } = { build: null, pods: null };
    let reads = 0;
    const { exitCode } = await run(
      {},
      {
        readEstimates: () => {
          reads += 1;
          return { coldBuildMs: 190_000, podsMs: 100_000 };
        },
        readPodState: () => ({ hasPodfile: true, lockText: 'A', manifestText: 'B' }),
        runPodInstall: async (_root, _writer, options) => {
          seen.pods = options?.estimateMs;
          return { ok: true, durationMs: 18000 };
        },
        buildIos: async (args) => {
          seen.build = (args as { estimateMs?: number | null }).estimateMs;
          return makeIosBuildSuccess({
            appPath: join(root, 'build', 'Fixture.app'),
            bundleId: 'com.example.app',
            durationMs: 161000,
            scheme: 'Fixture',
          });
        },
      },
    );

    expect(exitCode).toBe(null);
    expect(seen.build).toBe(190_000);
    expect(seen.pods).toBe(100_000);
    expect(reads).toBe(1);
  });

  test('a stats file this Stim cannot read costs the run nothing: it builds with no estimate', async () => {
    reserve();
    writeFileSync(join(tmpHome, 'stats.json'), 'not json at all');
    const { recordStats } = recorder();
    const seen: unknown[] = [];
    const { exitCode, stderr } = await run(
      {},
      {
        recordStats,
        buildIos: async (args) => {
          seen.push((args as { estimateMs?: number | null }).estimateMs);
          return makeIosBuildSuccess({
            appPath: join(root, 'build', 'Fixture.app'),
            bundleId: 'com.example.app',
            durationMs: 161000,
            scheme: 'Fixture',
          });
        },
      },
    );

    expect(exitCode).toBe(null);
    expect(seen).toEqual([null]);
    expect(stderr).not.toMatch(/stats/i);
    expect(readFileSync(join(tmpHome, 'stats.json'), 'utf-8')).toBe('not json at all');
  });

  test('a cache hit is recorded as a hit', async () => {
    reserve();
    const { runs, recordStats } = recorder();
    await run({}, { recordStats, resolveBuild: (_platform, _key) => join(root, 'cached', 'Fixture.app') });

    expect(runs).toHaveLength(1);
    expect(runs[0]?.run.cacheHit).toBe('local');
  });

  test('a run that ends through fail() is recorded once as failed', async () => {
    reserve();
    const { runs, recordStats } = recorder();
    const { exitCode } = await run(
      {},
      {
        recordStats,
        buildIos: async () => makeIosBuildFailure({ code: 'STIM_BUILD_FAILED', durationMs: 90000, diagnostics: [] }),
      },
    );

    expect(exitCode).toBe(1);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.run.failed).toBe(true);
  });

  test('a refusal before a cache key exists is not a run', async () => {
    reserve();
    const { runs, recordStats } = recorder();
    const { exitCode } = await run({}, { recordStats, resolveProjectMetro: async () => ({ missing: true }) });

    expect(exitCode).toBe(1);
    expect(runs).toEqual([]);
  });

  test('an uncaught exception after the cache key is recorded as failed, once', async () => {
    reserve();
    const { runs, recordStats } = recorder();
    await expect(() =>
      run(
        {},
        {
          recordStats,
          buildIos: async () => {
            throw new Error('xcodebuild exploded');
          },
        },
      ),
    ).rejects.toThrow(/xcodebuild exploded/);

    expect(runs).toHaveLength(1);
    expect(runs[0]?.run.failed).toBe(true);
  });

  test('a recorder that throws leaves the exit status alone and says so once', async () => {
    reserve();
    const throwing = () => {
      throw new Error('stats disk is full');
    };
    const ok = await run({}, { recordStats: throwing });
    expect(ok.exitCode).toBe(null);
    expect(ok.stderr).toMatch(/Run statistics could not be recorded: stats disk is full/);

    const failed = await run(
      {},
      {
        recordStats: throwing,
        buildIos: async () => makeIosBuildFailure({ code: 'STIM_BUILD_FAILED', durationMs: 90000, diagnostics: [] }),
      },
    );
    expect(failed.exitCode).toBe(1);
  });

  test('a throw after the success reporter recorded does not add a second, failed run', async () => {
    reserve();
    const { runs, recordStats } = recorder();
    await expect(() =>
      run(
        {},
        {
          recordStats,
          createWriter: (file: string) => ({
            file,
            write: () => true,
            close: () => {
              throw new Error('the build log vanished');
            },
            written: 0,
            dropped: 0,
            lastError: null,
          }),
        },
      ),
    ).rejects.toThrow(/the build log vanished/);

    expect(runs).toHaveLength(1);
    expect(runs[0]?.run.failed).toBe(false);
  });
});

describe('optimization configuration', () => {
  test('disabling artifact caching skips local reads, writes and remote provider loading', async () => {
    reserve();
    const { exitCode, calls } = await run(
      {},
      {
        resolveSettings: () => ({ optimizations: { buildCache: false } }),
        resolveBuild: () => {
          throw new Error('unexpected lookup');
        },
        storeBuild: () => {
          throw new Error('unexpected store');
        },
        loadProjectProvider: () => {
          throw new Error('unexpected legacy provider');
        },
        loadCacheProvider: () => {
          throw new Error('unexpected provider');
        },
        resolveCacheProviderConfig: () => ({ provider: 'fixture', options: {} }),
      },
    );
    expect(exitCode).toBeNull();
    expect(calls.order).toContain('buildIos');
    expect(calls.order).not.toContain('storeBuild');
    expect(calls.order).not.toContain('uploadRemote');
  });

  test('disabling remote caching retains local reuse', async () => {
    reserve();
    const { exitCode, calls } = await run(
      {},
      {
        resolveSettings: () => ({ optimizations: { remoteBuildCache: false } }),
        resolveBuild: () => join(root, 'cached/Fixture.app'),
        loadProjectProvider: () => {
          throw new Error('unexpected legacy provider');
        },
        loadCacheProvider: () => {
          throw new Error('unexpected provider');
        },
        resolveCacheProviderConfig: () => ({ provider: 'fixture', options: {} }),
      },
    );
    expect(exitCode).toBeNull();
    expect(calls.order).not.toContain('buildIos');
  });

  test('disabling release bundle swaps forces a fresh build and passes compiler options', async () => {
    reserve();
    const ios = { compilationCache: false, swiftCompilationCache: true, prefixMapping: false };
    const { exitCode, calls } = await run(
      { configuration: 'Release' },
      {
        resolveSettings: () => ({ optimizations: { releaseBundleSwap: false, ios } }),
        resolveBuild: () => {
          throw new Error('unexpected release lookup');
        },
        swapJsBundle: () => {
          throw new Error('unexpected swap');
        },
      },
    );
    expect(exitCode).toBeNull();
    expect(calls.order).toContain('buildIos');
    expect(calls.args.buildIos.optimizations).toEqual(ios);
    expect(calls.args.storeBuild.key).toMatch(/opt-/);
  });
});

describe('EAS development builds', () => {
  test('interrupting EAS lookup reports one JSON cancellation before building or installing', async () => {
    reserve();
    const result = await run(
      { json: true, easProfile: 'development' },
      {
        detectIsExpo: () => true,
        resolveEasDevelopmentBuild: async () => {
          process.emit('SIGINT');
          throw Object.assign(new Error('EAS lookup was cancelled.'), { code: 'STIM_CANCELLED' });
        },
      },
    );
    expect(result.logs).toHaveLength(1);
    expect(parseFirst(result.logs)).toMatchObject({ code: 'STIM_CANCELLED' });
    expect(result.exitCode).toBe(130);
    expect(result.calls.order).not.toContain('buildIos');
    expect(result.calls.order).not.toContain('installIosApp');
  });

  async function runEasDevice(overrides: Partial<IosDeps> = {}) {
    reserve();
    const udid = '00008030-001A2B3C4D5E802E';
    return run(
      { json: true, device: udid, easProfile: 'development-device' },
      {
        detectIsExpo: () => true,
        listIosDevices: () => [
          {
            udid,
            name: 'Test Phone',
            bootState: 'booted',
            developerModeStatus: 'enabled',
            pairingState: 'paired',
            transportType: 'wired',
          },
        ],
        resolveEasDevelopmentBuild: async () => ({
          ok: true,
          path: join(root, 'Eas.app'),
          fingerprint: 'eas-fingerprint',
          cacheKey: 'eas-device-key',
          cacheHit: 'remote',
        }),
        devClientScheme: () => 'exp+fixture',
        ...overrides,
      },
    );
  }

  test('installs an EAS device app after the provisioning gate without modifying its signature', async () => {
    const { logs, calls } = await runEasDevice();
    expect(calls.args.gateProfileForDevice).toMatchObject({
      appPath: join(root, 'Eas.app'),
      udid: '00008030-001A2B3C4D5E802E',
    });
    expect(calls.args.installIosDeviceApp).toMatchObject({
      appPath: join(root, 'Eas.app'),
      udid: '00008030-001A2B3C4D5E802E',
    });
    expect(calls.order.indexOf('gateProfileForDevice')).toBeLessThan(calls.order.indexOf('installIosDeviceApp'));
    expect(parseFirst(logs)).toMatchObject({ launched: true, cacheHit: 'remote' });
    for (const step of ['sealAppForDevice', 'buildIos', 'ensureOwnedDevice']) expect(calls.order).not.toContain(step);
  });

  test('interrupting the provisioning gate reports one JSON cancellation and never installs', async () => {
    const result = await runEasDevice({
      gateProfileForDevice: async () => {
        process.emit('SIGINT');
        throw Object.assign(new Error('Signing was cancelled.'), { code: 'STIM_CANCELLED' });
      },
    });
    expect(result.logs).toHaveLength(1);
    expect(parseFirst(result.logs)).toMatchObject({ code: 'STIM_CANCELLED' });
    expect(result.exitCode).toBe(130);
    expect(result.calls.order).not.toContain('installIosDeviceApp');
    expect(result.calls.order).not.toContain('sealAppForDevice');
  });

  test('an EAS provisioning refusal points to EAS registration and rebuilding', async () => {
    const { logs, calls } = await runEasDevice({
      gateProfileForDevice: () => ({
        ok: false,
        code: 'STIM_PROFILE_MISMATCH',
        reason: 'Device is not in the profile.',
        remedy: 'Xcode remedy.',
      }),
    });
    expect(parseFirst(logs)).toMatchObject({ code: 'STIM_PROFILE_MISMATCH' });
    expect(parseFirst(logs).remedy).toContain('npx eas-cli device:create');
    expect(parseFirst(logs).remedy).toContain('npx eas-cli build --platform ios --profile development-device');
    expect(parseFirst(logs).remedy).not.toContain('Xcode');
    for (const step of ['installIosDeviceApp', 'sealAppForDevice', 'buildIos']) expect(calls.order).not.toContain(step);
  });

  test('an EAS device app without a dev-client scheme refuses instead of re-signing', async () => {
    const { logs, calls } = await runEasDevice({ devClientScheme: () => undefined });
    expect(parseFirst(logs)).toMatchObject({ code: 'STIM_BAD_ARG' });
    expect(parseFirst(logs).remedy).toContain('npx expo install expo-dev-client');
    for (const step of ['installIosDeviceApp', 'sealAppForDevice', 'buildIos']) expect(calls.order).not.toContain(step);
  });

  test.each(['default', 'tablet'])('installs the EAS artifact in slot %s without a local build', async (slot) => {
    reserve();
    const path = join(root, 'Eas.app');
    const resolveEasDevelopmentBuild = vi.fn<NonNullable<IosDeps['resolveEasDevelopmentBuild']>>(async () => ({
      ok: true as const,
      path,
      fingerprint: 'eas-fingerprint',
      cacheKey: 'eas-key',
      cacheHit: 'remote' as const,
    }));
    const { logs, calls } = await run(
      { json: true, slot, easProfile: 'development-simulator' },
      {
        detectIsExpo: () => true,
        resolveEasDevelopmentBuild,
        devClientScheme: () => 'exp+fixture',
        resolveSettings: () => ({ ios: { configuration: 'Release' } }),
      },
    );
    expect(resolveEasDevelopmentBuild).toHaveBeenCalledWith(
      expect.objectContaining({ profile: 'development-simulator', platform: 'ios' }),
    );
    expect(calls.args.ensureOwnedDevice).toMatchObject(slot === 'default' ? {} : { slot });
    expect(calls.args.installIosApp.appPath).toBe(path);
    expect(calls.args.launchIosApp).toMatchObject({ metroPort: 8082, devClientScheme: 'exp+fixture' });
    expect(parseFirst(logs)).toMatchObject({
      fingerprint: 'eas-fingerprint',
      cacheKey: 'eas-key',
      cacheHit: 'remote',
      launched: true,
    });
    for (const step of [
      'fingerprint',
      'resolveBuild',
      'loadProjectProvider',
      'runPrebuild',
      'runPodInstall',
      'buildIos',
      'uploadRemote',
    ]) {
      expect(calls.order).not.toContain(step);
    }
  });

  test('a missing EAS build refuses before creating or booting a simulator', async () => {
    reserve();
    const { logs, calls } = await run(
      { json: true, easProfile: 'development' },
      {
        detectIsExpo: () => true,
        resolveEasDevelopmentBuild: async () => ({
          ok: false,
          code: 'STIM_EAS_BUILD_MISSING',
          message: 'No match',
          remedy: 'Run the approved EAS build command.',
        }),
      },
    );
    expect(parseFirst(logs)).toMatchObject({ code: 'STIM_EAS_BUILD_MISSING' });
    expect(calls.order).not.toContain('ensureOwnedDevice');
    expect(calls.order).not.toContain('buildIos');
    expect(calls.order).not.toContain('installIosApp');
  });

  test('conflicting local selectors refuse before querying EAS', async () => {
    const { logs } = await run(
      { json: true, easProfile: 'development', configuration: 'Release' },
      {
        detectIsExpo: () => true,
      },
    );
    expect(parseFirst(logs)).toMatchObject({ code: 'STIM_BAD_ARG' });
  });

  test('an empty simulator selector on an EAS device run refuses before EAS uploads or downloads', async () => {
    reserve();
    const resolveEasDevelopmentBuild = vi.fn<() => Promise<null>>(async () => null);
    const { logs } = await run(
      { json: true, device: true, easProfile: 'development-device', deviceType: '' },
      { detectIsExpo: () => true, resolveEasDevelopmentBuild },
    );
    expect(parseFirst(logs)).toMatchObject({ code: 'STIM_BAD_ARG' });
    expect(resolveEasDevelopmentBuild).not.toHaveBeenCalled();
  });
});

test('a named iOS run scopes allocation, launch verification, collector and build records', async () => {
  reserve();
  const result = await run({ json: true, slot: 'tablet' });
  expect(result.exitCode).toBe(null);
  expect(parseFirst(result.logs).slot).toBe('tablet');
  expect(result.calls.args.ensureOwnedDevice).toMatchObject({ slot: 'tablet' });
  expect(result.calls.args.ensureBooted).toMatchObject({ slot: 'tablet' });
  expect(result.calls.args.replaceCollector).toMatchObject({ slot: 'tablet' });
  expect(result.calls.args.verifyLaunch).toMatchObject({ slot: 'tablet' });
  const records = parseNdjsonText(readFileSync(join(workspaceLogsDir(root), 'build-ios.tablet.ndjson'), 'utf8'));
  expect(records.length).toBeGreaterThan(0);
  expect(records.every((record) => record.slot === 'tablet')).toBe(true);
});

describe('--plan', () => {
  test('refuses with the holder and its remedy when a run holds the workspace during fingerprinting', async () => {
    const message =
      "This workspace's native-run lock is held by `stim ios` (pid 1), so Stim cannot fingerprint the project now.";
    const remedy = 'Run the command again after it finishes.';
    const { logs, exitCode } = await run(
      { plan: true, json: true },
      {
        fingerprint: async () => {
          throw Object.assign(new Error(message), { code: 'STIM_LOCK_REFUSED', remedy });
        },
      },
    );
    expect(exitCode).toBe(1);
    expect(parseFirst(logs)).toMatchObject({ code: 'STIM_NO_FINGERPRINT', message, remedy });
  });
  test('preserves the retry remedy when the engine store is busy during fingerprinting', async () => {
    const store = join(root, 'engine-store');
    const engine = vi.spyOn(engineSwitch, 'ownStoreEngine').mockReturnValue({ root: store, build: '0123456789ab' });
    const lock = await takeLock(store, '.lock.sock');
    try {
      expect(lock).not.toBeNull();
      let fingerprinting = false;
      let settled = false;
      const planned = run(
        { plan: true, json: true },
        {
          fingerprint: async (path) => {
            fingerprinting = true;
            return withFingerprintOwnership(
              testContext({ home: join(root, 'home'), projectRoot: path }),
              path,
              async () => {
                throw new Error('fingerprinting must not run while the engine store is locked');
              },
            );
          },
        },
      ).finally(() => {
        settled = true;
      });
      await vi.waitFor(() => expect(fingerprinting).toBe(true));
      for (let attempt = 0; attempt < 240; attempt++) {
        if (settled) break;
        await new Promise((resolve) => setImmediate(resolve));
        await vi.advanceTimersByTimeAsync(50);
      }
      const { logs, exitCode } = await planned;
      expect(exitCode).toBe(1);
      expect(parseFirst(logs)).toMatchObject({
        code: 'STIM_NO_FINGERPRINT',
        message: expect.stringContaining('the engine store is busy'),
        remedy:
          'Wait a few seconds while another Stim command uses or switches the engine, then retry the same Stim command.',
      });
    } finally {
      await lock?.release();
      engine.mockRestore();
    }
  });

  test('reports the evaluator refusal and its redacted diagnostic', async () => {
    const { logs, errs, exitCode } = await run(
      { plan: true, json: true },
      {
        fingerprint: async () => ({
          uncertain: 'config evaluator exited 1',
          evaluator: 'config',
          remedy: 'Fix the app config.',
          stderrTail: ['config failed: ***'],
        }),
      },
    );
    expect(exitCode).toBe(1);
    expect(parseFirst(logs)).toMatchObject({
      code: 'STIM_NO_FINGERPRINT',
      message: expect.stringContaining('config evaluator exited 1'),
      remedy: 'Fix the app config.',
    });
    expect(errs.join('\n')).toContain('config failed: ***');
  });

  const debugKey = buildCacheKey('ios', FINGERPRINT, { isSimulator: true, arch: 'arm64' });

  test.each(['flag', 'setting'])(
    'the remote backend from the %s is refused: a plan cannot read its architecture',
    async (origin) => {
      const { logs, exitCode, calls } = await run(
        { plan: true, json: true, configuration: 'Release', ...(origin === 'flag' ? { remote: 'proxy' } : {}) },
        { resolveSettings: () => ({ ios: { remote: 'proxy' } }) },
      );
      expect(exitCode).toBe(1);
      expect(parseFirst(logs)).toMatchObject({ code: 'STIM_BAD_ARG' });
      expect(parseFirst(logs).message).toContain(origin === 'flag' ? '--remote is proxy' : 'ios.remote is proxy');
      expect(parseFirst(logs).remedy).toContain('--remote local');
      expect(calls.order).not.toContain('fingerprint');
      const local = await run(
        { plan: true, json: true, configuration: 'Release', remote: 'local' },
        { resolveSettings: () => ({ ios: { remote: 'proxy' } }) },
      );
      expect(local.calls.order).toContain('fingerprint');
    },
  );

  test('ios.remote auto with an invalid STIM_REMOTE_BUILD blames the variable, not ios.remote', async () => {
    process.env.STIM_REMOTE_BUILD = 'bad word';
    try {
      const { logs, exitCode } = await run(
        { plan: true, json: true },
        { resolveSettings: () => ({ ios: { remote: 'auto' } }) },
      );
      expect(exitCode).toBe(1);
      const refusal = parseFirst(logs);
      expect(refusal).toMatchObject({ code: 'STIM_BAD_ARG' });
      expect(refusal.message).toContain('--remote-build / remote.build');
      expect(refusal.message).not.toContain('ios.remote');
      expect(refusal.remedy).toContain('remote-build local');
    } finally {
      delete process.env.STIM_REMOTE_BUILD;
    }
  });

  function storeEntry(key: string): string {
    const entry = entryDir('ios', key);
    mkdirSync(join(entry, 'Fixture.app'), { recursive: true });
    return entry;
  }

  function recordRuns(outcome: 'hit' | 'cold', durations: number[]) {
    for (const durationMs of durations) {
      recordRunStats(
        {
          platform: 'ios',
          projectKey: realpathSync.native(root),
          failed: false,
          cacheHit: outcome === 'hit' ? 'local' : false,
          waitedForBuild: false,
          durationMs,
          phases: {},
        },
        Date.now(),
      );
    }
  }

  const RUN_ONLY = [
    'ensureOwnedDevice',
    'ensureBooted',
    'buildIos',
    'storeBuild',
    'resolveBuild',
    'installIosApp',
    'runPrebuild',
    'runPodInstall',
    'acquireBuildLock',
    'ensureWorkspaceStorage',
  ];

  test('explicit local device and build flags override remote settings in the read-only plan', async () => {
    const { logs, exitCode, calls } = await run(
      { plan: true, json: true, remote: 'local', remoteBuild: 'local' },
      { resolveSettings: () => ({ ios: { remote: 'unreachable-mini' } }) },
    );
    expect(exitCode).toBeNull();
    expect(parseFirst(logs)).toMatchObject({
      cacheKey: debugKey,
      placement: 'this machine',
      buildPlacement: { preference: 'local', reason: 'builds on this machine' },
    });
    expect(calls.order.filter((name) => RUN_ONLY.includes(name))).toEqual([]);
    expect(existsSync(workspaceStateFile(root))).toBe(false);
  });

  test('a miss predicts a cold build from the cold history and touches no device, build or workspace state', async () => {
    reserve();
    recordRuns('cold', [300_000, 420_000, 400_000]);
    recordRuns('hit', [30_000]);
    const { logs, exitCode, calls } = await run({ plan: true, json: true });

    expect(exitCode).toBeNull();
    expect(logs).toHaveLength(1);
    expect(parseFirst(logs)).toEqual({
      platform: 'ios',
      fingerprint: FINGERPRINT,
      cacheKey: debugKey,
      cacheHit: false,
      provider: null,
      cacheSkipped: false,
      prebuild: 'none',
      outcome: 'cold',
      expectedMs: 400_000,
      basis: 3,
      placement: 'this machine',
      buildPlacement: {
        preference: 'auto',
        reason: 'chooses among enabled build machines at run time, after capacity and compatibility checks',
      },
      missReason: {
        kind: 'no-baseline',
        summary: 'no earlier build of this project in the cache to compare with',
        changes: [],
        changeCount: 0,
        baseline: null,
        rekeyedBy: [],
      },
    });
    expect(calls.order.filter((name) => RUN_ONLY.includes(name))).toEqual([]);
    expect(existsSync(workspaceStateFile(root))).toBe(false);
  });

  test('a local entry under the configuration key is a hit, and planning leaves its LRU time alone', async () => {
    const releaseKey = buildCacheKey('ios', FINGERPRINT, {
      configuration: 'Release',
      isSimulator: true,
      arch: 'arm64',
    });
    const entry = storeEntry(releaseKey);
    const old = new Date('2026-01-01T00:00:00Z');
    utimesSync(entry, old, old);
    recordRuns('hit', [20_000, 40_000]);

    const debug = await run({ plan: true, json: true });
    expect(parseFirst(debug.logs)).toMatchObject({ cacheHit: false, outcome: 'cold', expectedMs: null, basis: 0 });

    const release = await run({ plan: true, json: true, configuration: 'Release' });
    expect(parseFirst(release.logs)).toMatchObject({
      cacheKey: releaseKey,
      cacheHit: 'local',
      prebuild: null,
      outcome: 'hit',
      expectedMs: 30_000,
      basis: 2,
    });
    expect(statSync(entry).mtimeMs).toBe(old.getTime());
  });

  test('a remote provider hit is reported without storing the artifact locally', async () => {
    const asked: unknown[] = [];
    const { logs } = await run(
      { plan: true, json: true },
      {
        loadProjectProvider: async () => ({ name: 'eas', provider: { easCli: '/fixture/eas' } }),
        resolveRemote: async (args) => {
          asked.push(args);
          return { appPath: join(root, 'remote', 'Fixture.app') };
        },
      },
    );
    expect(parseFirst(logs)).toMatchObject({
      cacheHit: 'remote',
      provider: 'eas',
      outcome: 'hit',
      prebuild: null,
      placement: 'this machine',
      buildPlacement: { preference: 'auto', reason: 'cache hit; no compilation expected' },
    });
    expect(asked).toEqual([
      expect.objectContaining({ fingerprintHash: FINGERPRINT, runOptions: { configuration: 'Debug', arch: 'arm64' } }),
    ]);
    expect(existsSync(entryDir('ios', debugKey))).toBe(false);
  });

  function recordBaseline() {
    writeWorkspaceState(root, { lastIosBuild: { platform: 'ios', fingerprint: 'oldhash', cacheKey: 'old-key' } });
    mkdirSync(join(tmpHome, 'build-cache', 'ios', 'old-key'), { recursive: true });
    writeFileSync(
      join(tmpHome, 'build-cache', 'ios', 'old-key', 'inputs.json'),
      JSON.stringify({
        schema: FINGERPRINT_SCHEMA,
        hash: 'oldhash',
        inputs: [{ name: 'package:expo-camera', kind: 'package', hash: 'aa' }],
      }),
    );
    return statSync(workspaceStateFile(root)).mtimeMs;
  }

  const withClipboard = {
    fingerprint: async () =>
      iosFingerprint(FINGERPRINT, {
        inputs: [
          { name: 'package:expo-camera', kind: 'package', hash: 'aa' },
          { name: 'package:expo-clipboard', kind: 'package', hash: 'bb' },
        ],
      }),
  } as const;

  test('a miss names what changed since the baseline build without writing state', async () => {
    const written = recordBaseline();
    const { logs } = await run({ plan: true, json: true }, withClipboard);
    expect(parseFirst(logs).missReason).toEqual({
      kind: 'changed',
      summary: 'expo-clipboard added',
      changes: [{ source: 'package:expo-clipboard', change: 'added', category: 'package' }],
      changeCount: 1,
      baseline: { fingerprint: 'oldhash', from: 'workspace' },
      rekeyedBy: [],
    });
    expect(statSync(workspaceStateFile(root)).mtimeMs).toBe(written);
  });

  test('a miss the run would prebuild first says the changes predate that prebuild', async () => {
    recordBaseline();
    const { logs } = await run({ plan: true, json: true }, { ...withClipboard, planPrebuild: () => 'regenerate' });
    const payload = parseFirst(logs);
    expect(payload).toMatchObject({
      prebuild: 'regenerate',
      outcome: 'cold',
      missReason: {
        kind: 'prebuild-pending',
        summary: 'expo-clipboard added (before prebuild regenerates ios/)',
        changeCount: 1,
      },
    });
    expect(payload.refusal).toBeUndefined();
  });

  test('a plan with cache reads off gives no miss reason', async () => {
    recordBaseline();
    const { logs } = await run({ plan: true, json: true, buildCache: false }, withClipboard);
    const payload = parseFirst(logs);
    expect(payload).toMatchObject({ cacheSkipped: true, outcome: 'cold' });
    expect(payload.missReason).toBeUndefined();
  });

  test('a miss the run would refuse at prebuild is predicted as that refusal, not as a cold build', async () => {
    const { logs, exitCode } = await run({ plan: true, json: true }, { planPrebuild: () => 'refuse' });
    expect(exitCode).toBeNull();
    const payload = parseFirst(logs);
    expect(payload).toMatchObject({ prebuild: 'refuse', outcome: null, expectedMs: null });
    expect(payload.refusal.code).toBe('STIM_PREBUILD_FAILED');
  });

  test("an app config provider's output reaches neither stdout nor the workspace build log", async () => {
    const plugin = {
      resolveBuildCache: async () => {
        console.log('provider: looking up the build');
        return null;
      },
    };
    const { logs } = await run(
      { plan: true, json: true },
      {
        loadProjectProvider: async () => ({ name: 'chatty', provider: { plugin, options: {} } }),
        resolveRemote,
      },
    );
    expect(logs).toHaveLength(1);
    expect(parseFirst(logs)).toMatchObject({ cacheHit: false });
    expect(existsSync(buildLogFile(root))).toBe(false);
  });

  test.each([
    [{ device: true }, '--device'],
    [{ installRuntime: true }, '--install-runtime'],
    [{ simulatorApp: 'xcode' }, '--simulator-app'],
  ])('%o refuses because it does not apply to a plan', async (flags, flag) => {
    const { logs, exitCode, calls } = await run({ plan: true, json: true, ...flags });
    expect(exitCode).toBe(1);
    expect(logs).toHaveLength(1);
    expect(parseFirst(logs)).toMatchObject({ code: 'STIM_BAD_ARG', message: expect.stringContaining(flag) });
    expect(calls.order).toEqual([]);
  });

  test('an unknown --device-type refuses like the build does', async () => {
    const { logs, exitCode } = await run({ plan: true, json: true, deviceType: 'iPhone 1' });
    expect(exitCode).toBe(1);
    expect(parseFirst(logs).code).toBe('STIM_BAD_ARG');
  });
});

describe('iOS placement on a hosting Mac', () => {
  afterEach(() => vi.restoreAllMocks());
  const hostedDevice = {
    udid: '12345678-1234-1234-1234-123456789abc',
    name: 'iPhone 17 Pro',
    runtime: '27.0',
    deviceType: 'iPhone 17 Pro',
    deviceTypeId: 'iphone',
    runtimeId: 'ios27',
    architecture: 'x86_64' as const,
  };
  const placement: HostedIosPlacement = {
    machine: 'mini',
    selected: 'mini',
    session: '23456789-1234-1234-1234-123456789abc',
    appAttempt: 'attempt',
    device: hostedDevice,
    agent: { driver: 'none', setting: 'hosting.agentDriver' },
  };

  test.each([{ deviceType: 'iPhone 1' }, { runtime: '99.0' }, { simulatorApp: 'unknown' }])(
    'auto validates %j before probing or reclaiming',
    async (flags) => {
      const automatic = vi.fn<typeof automaticDevicePlacement>();
      const budget = vi.fn<() => Promise<{ refusal: null }>>(async () => ({
        refusal: null,
      }));
      const result = await run(
        { remote: 'auto', json: true, ...flags },
        { automaticDevicePlacement: automatic, diskFloorGate: budget },
      );
      expect(parseFirst(result.logs).code).toBe('STIM_BAD_ARG');
      expect(automatic).not.toHaveBeenCalled();
      expect(budget).not.toHaveBeenCalled();
    },
  );

  test.each(['auto', 'remote', 'remote-only'] as const)(
    '--remote %s asks automatic placement with that word instead of naming a machine',
    async (word) => {
      const automatic = vi
        .fn<typeof automaticDevicePlacement>()
        .mockRejectedValue(Object.assign(new Error('no host'), { code: 'STIM_HOSTING_REFUSED' }));
      const prepare = vi.fn<() => never>();
      const result = await run(
        { remote: word, json: true },
        { automaticDevicePlacement: automatic, prepareHostedIos: prepare },
      );
      expect(parseFirst(result.logs).code).toBe('STIM_HOSTING_REFUSED');
      expect(automatic).toHaveBeenCalledWith(expect.objectContaining({ platform: 'ios', placement: word }));
      expect(prepare).not.toHaveBeenCalled();
    },
  );

  test('stop cancels a remote-only placement wait, which got the run signal and its --wait', async () => {
    let aborted: boolean | undefined;
    const automatic = vi.fn<typeof automaticDevicePlacement>(async ({ signal }) => {
      const [claim] = readClaimSet(join(workspaceDir(root), 'native-run.lock')).live;
      assert(claim);
      requestNativeRunCancel(root, claim.claimId);
      process.emit('SIGINT');
      aborted = signal?.aborted;
      throw Object.assign(new Error('no host'), { code: 'STIM_HOSTING_REFUSED' });
    });
    const prepare = vi.fn<() => never>();
    const result = await run(
      { remote: 'remote-only', wait: '90', json: true },
      { automaticDevicePlacement: automatic, prepareHostedIos: prepare },
    );
    expect(automatic).toHaveBeenCalledWith(
      expect.objectContaining({ placement: 'remote-only', waitMs: 90_000, signal: expect.any(AbortSignal) }),
    );
    expect(aborted).toBe(true);
    expect(parseFirst(result.logs).code).toBe('STIM_CANCELLED');
    expect(prepare).not.toHaveBeenCalled();
  });

  test('ios.remote remote-only places automatically when no flag is passed', async () => {
    writeConfigSetting({ scope: 'workspace', projectPath: root }, 'ios', { remote: 'remote-only' });
    const automatic = vi
      .fn<typeof automaticDevicePlacement>()
      .mockRejectedValue(Object.assign(new Error('no host'), { code: 'STIM_HOSTING_REFUSED' }));
    await run({ json: true }, { automaticDevicePlacement: automatic });
    expect(automatic).toHaveBeenCalledWith(expect.objectContaining({ placement: 'remote-only' }));
  });

  test('an auto budget refusal keeps the build baseline and creates no failed history', async () => {
    const baseline = lastBuildRecord({
      startedAt: '2026-10-06T12:00:00Z',
      fingerprint: 'previous',
      cacheKey: 'previous-key',
      status: 'ok',
    });
    writeWorkspaceState(root, { lastIosBuild: baseline });
    const result = await run(
      { remote: 'auto', json: true },
      {
        automaticDevicePlacement: (args) =>
          automaticDevicePlacement(args, {
            machines: () => [],
            peek: () => ({ count: 0, max: 3, queued: 0, localLive: false }),
            capacity: () => ({ cpus: 4, loadPerCore: 1, maxLoadPerCore: 2, builds: 0, maxBuilds: 0 }),
            memory: () => 'normal',
            budget: async () => 'disk shortfall',
          }),
        diskFloorGate: async () => ({
          refusal: { code: 'STIM_LOW_DISK', message: 'disk shortfall', remedy: 'Free disk space.' },
        }),
      },
    );
    expect(parseFirst(result.logs).code).toBe('STIM_LOW_DISK');
    expect(readWorkspaceState(root)?.lastIosBuild).toEqual(baseline);
    expect(readWorkspaceState(root)?.buildHistory).toBeUndefined();
    expect(readWorkspaceState(root)?.ios).toMatchObject({ devicePlacement: { decision: 'local' } });
  });

  test('auto preserves the remedy on a placement refusal', async () => {
    const result = await run(
      { remote: 'auto', json: true },
      {
        automaticDevicePlacement: async () => {
          throw Object.assign(new Error('unreadable hosted record'), {
            code: 'STIM_HOSTING_REFUSED',
            remedy: 'Restore the record then run stim stop.',
          });
        },
      },
    );
    expect(parseFirst(result.logs).remedy).toBe('Restore the record then run stim stop.');
  });

  test.each([false, true])(
    'auto no-wait uses a host when admitted and the local capacity refusal otherwise: %s',
    async (admits) => {
      reserve();
      const connection = Object.create(offloadClient.BuildConnection.prototype) as offloadClient.BuildConnection;
      connection.close = () => {};
      const target: HostedNativeTarget = {
        host: {
          machine: 'mini',
          connection,
          credential: {
            machine: 'mini',
            transport: 'tailscale',
            address: 'mini.tail.ts.net',
            deviceId: 'client',
            serverKey: 'KKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKA',
            state: 'approved',
            requestedAt: '2026-10-07T12:00:00Z',
          },
        },
        choice: hostedDevice,
        session: null,
      };
      const baseline = lastBuildRecord({
        fingerprint: 'previous',
        cacheKey: 'previous-key',
        status: 'ok',
        startedAt: '2026-10-06T12:00:00Z',
      });
      writeWorkspaceState(root, { lastIosBuild: baseline });
      const diskFloorGate = vi.fn<() => Promise<{ refusal: null }>>(async () => ({
        refusal: null,
      }));
      const { logs, stderr, exitCode, calls } = await run(
        { remote: 'auto', wait: false, json: true, simulatorApp: 'xcode' },
        {
          automaticDevicePlacement: (args) =>
            automaticDevicePlacement(args, {
              machines: () => ['mini'],
              peek: () => ({ count: 3, max: 3, queued: 0, localLive: false }),
              capacity: () => ({ cpus: 4, loadPerCore: 3, maxLoadPerCore: 2, builds: 0, maxBuilds: 0 }),
              memory: () => 'normal',
              probe: async (machine) =>
                admits
                  ? {
                      target,
                      probe: {
                        machine,
                        offer: {
                          platform: 'ios',
                          choice: hostedDevice,
                          declined: null,
                          capacity: { available: 1 },
                          resources: { loadPerCore: 0.5, memoryFreeBytes: 100, memoryPressure: 'normal' },
                        },
                      },
                    }
                  : { probe: { machine, failure: 'declined: occupied' } },
            }),
          diskFloorGate,
          checkDeviceCapacity: () => ({ code: 'STIM_AT_CAPACITY', message: '3/3 devices in use', remedy: 'stim stop' }),
          placeHostedIos: async (_target, args) => {
            const hosted = { ...placement, selected: 'auto', reason: target.selection!.reason };
            args.reserved(hosted);
            return { placement: hosted, launched: 'unverified' };
          },
        },
      );
      expect(logs).toHaveLength(1);
      expect(stderr).toContain('placement:');
      expect(exitCode).toBe(admits ? null : 1);
      expect(parseFirst(logs)).toMatchObject(
        admits
          ? { devicePlacement: { decision: 'hosted', machine: 'mini' }, host: { selected: 'auto' } }
          : { code: 'STIM_AT_CAPACITY' },
      );
      expect(diskFloorGate).toHaveBeenCalledTimes(admits ? 0 : 1);
      const builtRecord = expect.objectContaining({ status: 'ok' });
      const history = expect.any(Object);
      expect(readWorkspaceState(root)?.lastIosBuild).toEqual(admits ? builtRecord : baseline);
      expect(readWorkspaceState(root)?.buildHistory).toEqual(admits ? history : undefined);
      expect(readWorkspaceState(root)?.ios).toMatchObject({
        devicePlacement: { decision: admits ? 'hosted' : 'local' },
      });
      expect(stderr.includes('iosSimulatorApp is ignored')).toBe(admits);
      expect(calls.order).not.toContain('ensureOwnedDevice');
    },
  );

  test.each([false, true])(
    'auto local decisions survive run facts and status state with setting: %s',
    async (setting) => {
      reserve();
      let budgetChecks = 0;
      if (setting) writeConfigSetting({ scope: 'workspace', projectPath: root }, 'ios.remote', 'auto');
      const { logs, exitCode } = await run(
        { ...(setting ? {} : { remote: 'auto' }), json: true },
        {
          automaticDevicePlacement: (args) =>
            automaticDevicePlacement(args, {
              machines: () => [],
              peek: () => ({ count: 1, max: 3, queued: 0, localLive: true }),
            }),
          diskFloorGate: async () => {
            budgetChecks += 1;
            return { refusal: null };
          },
        },
      );
      expect(exitCode).toBe(null);
      expect(budgetChecks).toBe(1);
      expect(parseFirst(logs)).toMatchObject({
        devicePlacement: { decision: 'local', reason: "this workspace's device runs here" },
      });
      expect(readLastBuilds(readWorkspaceState(root)).ios?.devicePlacement).toMatchObject({ decision: 'local' });
      expect(readWorkspaceState(root)?.ios).toMatchObject({ devicePlacement: { decision: 'local' } });
    },
  );
  test.each(['flag', 'setting'])('local overrides a machine ios.remote auto and asks no Mac: %s', async (via) => {
    reserve();
    writeConfigSetting({ scope: 'machine' }, 'ios.remote', 'auto');
    if (via === 'setting') writeConfigSetting({ scope: 'workspace', projectPath: root }, 'ios.remote', 'local');
    const automatic = vi.fn<typeof automaticDevicePlacement>();
    const hosted = vi.fn<typeof prepareHostedIos>();
    const { exitCode, calls } = await run(
      { ...(via === 'flag' ? { remote: 'local' } : {}), json: true },
      { automaticDevicePlacement: automatic, prepareHostedIos: hosted },
    );
    expect(exitCode).toBe(null);
    expect(automatic).not.toHaveBeenCalled();
    expect(hosted).not.toHaveBeenCalled();
    expect(calls.order).toContain('ensureOwnedDevice');
  });

  test.each([false, true])('missing hosting approval is a coded command refusal in JSON mode %s', async (json) => {
    writeConfigSetting({ scope: 'machine' }, 'remote.machines', ['mini']);
    writeFileSync(deviceHostMachinesFile(), JSON.stringify({ version: 2, machines: [] }));
    const result = await run({ remote: 'mini', json }, { prepareHostedIos });
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('STIM_HOSTING_REFUSED');
    expect(result.stderr).toContain('stim remote add mini');
    expect(result.logs).toHaveLength(json ? 1 : 0);
    const expected = expect.objectContaining({ code: 'STIM_HOSTING_REFUSED', remedy: 'Run stim remote add mini.' });
    expect(result.logs.map((line) => JSON.parse(line))).toEqual(json ? [expected] : []);
    expect(result.calls.order).not.toContain('buildIos');
  });

  test.each(['default', 'tablet'])(
    'a running local simulator in slot %s refuses hosting before connecting',
    async (slot) => {
      upsertProject(
        root,
        slot === 'default'
          ? { platforms: { ios: { owned: true, deviceUdid: 'LOCAL' } } }
          : { deviceSlots: { tablet: { ios: { owned: true, deviceUdid: 'LOCAL' } } } },
      );
      const connect = vi.fn<() => never>();
      const { logs, exitCode } = await run(
        { remote: 'mini', slot, json: true },
        { prepareHostedIos: connect, listAllIosSims: () => [{ udid: 'LOCAL', state: 'Booted', name: 'stim-local' }] },
      );
      expect(exitCode).toBe(1);
      expect(logs).toHaveLength(1);
      expect(parseFirst(logs)).toMatchObject({
        code: 'STIM_BAD_ARG',
        message: `This workspace's iOS simulator for slot ${slot} runs on this Mac; run stim stop first.`,
      });
      expect(connect).not.toHaveBeenCalled();
    },
  );

  test.each(['27.0', 'iOS 27.0'])(
    'a hosted runtime mismatch labels the recorded runtime %s as iOS',
    async (runtime) => {
      writeConfigSetting({ scope: 'machine' }, 'remote.machines', ['mini']);
      writeFileSync(
        deviceHostMachinesFile(),
        JSON.stringify({
          version: 2,
          machines: [
            {
              machine: 'mini',
              transport: 'tailscale',
              address: 'mini.tail.ts.net',
              deviceId: 'client',
              serverKey: 'KKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKA',
              state: 'approved',
              requestedAt: '2026-10-05T12:00:00Z',
            },
          ],
        }),
      );
      writeHostedIos(root, 'default', { ...placement, device: { ...hostedDevice, runtime } });
      const endpoint = vi.spyOn(tailnet, 'resolveEndpoint').mockResolvedValue({
        url: 'ws://127.0.0.1:1',
        host: 'mini',
        servername: 'mini',
      });
      const connection = Object.create(offloadClient.BuildConnection.prototype) as offloadClient.BuildConnection;
      connection.close = () => {};
      connection.request = async () => ({
        result: {
          id: placement.session,
          platform: 'ios',
          state: 'ready',
          device: { ...hostedDevice, runtime },
        },
      });
      const open = vi.spyOn(offloadClient.BuildConnection, 'open').mockResolvedValue(connection);
      try {
        const { logs, exitCode, calls } = await run(
          { remote: 'mini', runtime: '26.5', json: true },
          { prepareHostedIos },
        );
        expect(exitCode).toBe(1);
        expect(logs).toHaveLength(1);
        expect(parseFirst(logs)).toMatchObject({
          code: 'STIM_HOSTING_REFUSED',
          message: expect.stringContaining('iPhone 17 Pro (iOS 27.0); run stim stop first'),
        });
        expect(calls.order).not.toContain('buildIos');
      } finally {
        open.mockRestore();
        endpoint.mockRestore();
      }
    },
  );

  test('a shut-down local simulator permits hosted placement after stop', async () => {
    upsertProject(root, { platforms: { ios: { owned: true, deviceUdid: 'LOCAL' } } });
    const connect = vi.fn<NonNullable<IosDeps['prepareHostedIos']>>(async () => {
      throw Object.assign(new Error('fixture host offer declined'), { code: 'STIM_HOSTING_REFUSED' });
    });
    const { logs } = await run(
      { remote: 'mini', json: true },
      { prepareHostedIos: connect, listAllIosSims: () => [{ udid: 'LOCAL', state: 'Shutdown', name: 'stim-local' }] },
    );
    expect(connect).toHaveBeenCalled();
    expect(parseFirst(logs).code).toBe('STIM_HOSTING_REFUSED');
  });

  test('an unreadable sibling hosting slot does not block a local default-slot run', async () => {
    reserve();
    writeWorkspaceState(root, { deviceSlots: { tablet: { ios: { host: { machine: 'mini', session: '' } } } } });
    const { logs, exitCode, calls } = await run({ json: true });
    expect(exitCode).toBe(null);
    expect(logs).toHaveLength(1);
    expect(parseFirst(logs)).toMatchObject({ launched: true });
    expect(calls.order).toContain('buildIos');
  });

  test('an unreadable hosting record refuses only its own slot with a recovery remedy', async () => {
    writeWorkspaceState(root, { deviceSlots: { tablet: { ios: { host: { machine: 'mini', session: '' } } } } });
    const { logs, exitCode, calls } = await run({ slot: 'tablet', json: true });
    expect(exitCode).toBe(1);
    expect(logs).toHaveLength(1);
    expect(parseFirst(logs)).toMatchObject({
      code: 'STIM_HOSTING_REFUSED',
      message: expect.stringContaining('deviceSlots.tablet.ios.host.session'),
      remedy: expect.stringContaining('stim stop --slot tablet'),
    });
    expect(calls.order).not.toContain('buildIos');
  });

  test('--no-metro-check refuses hosted Debug before connecting', async () => {
    const connect = vi.fn<() => never>();
    const { logs } = await run({ remote: 'mini', metroCheck: false, json: true }, { prepareHostedIos: connect });
    expect(parseFirst(logs)).toMatchObject({
      code: 'STIM_BAD_ARG',
      message: expect.stringContaining('--no-metro-check'),
    });
    expect(connect).not.toHaveBeenCalled();
  });

  test.each([
    { device: true, remote: 'mini' },
    { device: true, remote: 'auto' },
    { remote: 'mini', simulatorApp: 'xcode' },
  ])('refuses unsupported target flags before host access or local creation: %j', async (opts) => {
    const connect = vi.fn<() => never>(() => {
      throw new Error('unexpected connection');
    });
    const { logs, calls, exitCode } = await run({ ...opts, json: true }, { prepareHostedIos: connect });
    expect(exitCode).toBe(1);
    expect(parseFirst(logs).code).toBe('STIM_BAD_ARG');
    expect(connect).not.toHaveBeenCalled();
    expect(calls.order).not.toContain('ensureOwnedDevice');
  });

  test.each([undefined, 'other', 'proxy'])(
    'a recorded host refuses switching to %s before runtime installation',
    async (remote) => {
      writeHostedIos(root, 'default', placement);
      const install = vi.fn<() => Promise<{ ok: true }>>(async () => ({ ok: true }));
      const { logs, calls } = await run(
        { remote, runtime: '26.5', installRuntime: true, json: true },
        { installHostedIosRuntime: install },
      );
      expect(parseFirst(logs)).toMatchObject({
        code: 'STIM_BAD_ARG',
        message: expect.stringContaining('runs on mini; run stim stop first'),
      });
      expect(install).not.toHaveBeenCalled();
      expect(calls.order).not.toContain('ensureOwnedDevice');
      expect(calls.order).not.toContain('buildIos');
    },
  );

  test.each(['Debug', 'Release'])(
    'builds %s for the offered architecture before reservation and never touches a local device',
    async (configuration) => {
      reserve();
      const links = { desktop: 'https://stim.appandflow.com/open?v=1&machine=fixture&workspace=fixture' };
      vi.spyOn(desktopLinks, 'workspaceLinks').mockResolvedValue(links);
      const delivered = { ...placement, device: { ...hostedDevice, name: 'stim-fixture-remote' } };
      const order: string[] = [];
      const close = vi.fn<() => void>();
      const prepare: LooseDeps['prepareHostedIos'] = async () => {
        order.push('offer');
        return { host: { machine: 'mini', connection: { close } }, choice: hostedDevice, session: null };
      };
      const { logs, calls, exitCode } = await run(
        { remote: 'mini', configuration, deviceType: 'iPhone 17 Pro', runtime: 'iOS 27.0', json: true },
        {
          prepareHostedIos: prepare,
          checkDeviceCapacity: () => {
            throw new Error('local quota applied to hosted device');
          },
          diskFloorGate: () => {
            throw new Error('local device budget applied to hosted device');
          },
          hostSimulatorArch: () => 'arm64',
          buildIos: async (args) => {
            order.push('build');
            vi.advanceTimersByTime(1000);
            expect(args.destination).toBe('generic/platform=iOS Simulator');
            expect(args.arch).toBe('x86_64');
            return makeIosBuildSuccess({ appPath: join(root, 'Fixture.app'), bundleId: 'com.example.app' });
          },
          placeHostedIos: async (_target, args) => {
            order.push('reserve');
            expect(args.selectors).toEqual({ deviceType: 'iPhone 17 Pro', runtime: 'iOS 27.0' });
            args.reserved(delivered);
            return { placement: delivered, launched: args.release ? true : 'unverified' };
          },
        },
      );
      expect(exitCode).toBe(null);
      expect(order).toEqual(['offer', 'build', 'reserve']);
      const facts = parseFirst(logs);
      expect(logs).toHaveLength(1);
      expect(facts.udid).toBeNull();
      expect(facts.deviceName).toBe('stim-fixture-remote');
      expect(facts.agentDevice).toBeUndefined();
      expect(facts.devicePlacement).toMatchObject({ decision: 'hosted', machine: 'mini' });
      expect(facts.links).toEqual(links);
      expect(facts.host).toMatchObject({
        machine: 'mini',
        device: { name: 'stim-fixture-remote', runtime: '27.0' },
        agent: { driver: 'none' },
      });
      expect(facts.cacheKey).toContain('x86-64');
      const stats = sharedState.readStats().record;
      expect(stats?.machine.ios?.runs).toBe(1);
      expect(stats?.history).toBeUndefined();
      expect(JSON.stringify(facts).includes(hostedDevice.udid)).toBe(false);
      for (const native of ['ensureOwnedDevice', 'ensureBooted', 'installIosApp', 'launchIosApp', 'replaceCollector'])
        expect(calls.order).not.toContain(native);
      expect(getProject(root)?.platforms?.ios).toBeUndefined();
      expect(close).toHaveBeenCalledOnce();
      const records = buildRecords();
      expect(records.find((r) => r.marker)).toMatchObject({
        event: 'launch_attempt',
        platform: 'ios',
        slot: 'default',
        appId: 'com.example.app',
        remote: true,
        host: 'mini',
      });
      expect(records.filter((r) => String(r.event).startsWith('launch_')).map((r) => [r.event, r.level])).toEqual([
        ['launch_attempt', 'info'],
        ['launch_verified', 'info'],
      ]);
    },
  );

  test('logs --errors after a hosted launch drops errors from the launch before it', async () => {
    reserve();
    const { exitCode } = await run(
      { remote: 'mini', json: true },
      {
        prepareHostedIos: async () => ({
          host: { machine: 'mini', connection: { close() {} } },
          choice: hostedDevice,
          session: null,
        }),
        buildIos: async () => makeIosBuildSuccess({ appPath: join(root, 'Fixture.app'), bundleId: 'com.example.app' }),
        placeHostedIos: async (_target, args) => {
          args.reserved(placement);
          return { placement, launched: 'unverified' };
        },
        verifyLaunch: async () => ({ verified: false, timedOut: true, waitedMs: 20000 }),
      },
    );
    expect(exitCode).toBe(null);
    expect(buildRecords().find((r) => r.event === 'launch_unverified')).toMatchObject({ level: 'warn' });
    const launchTs = Number(buildRecords().find((r) => r.marker)?.ts);
    const logsDir = workspaceLogsDir(root);
    const client = (ts: number, msg: string) => ({ ts, src: 'client', platform: 'ios', level: 'error', msg });
    writeFileSync(
      join(logsDir, 'client.ndjson'),
      [client(launchTs - 1000, 'before'), client(launchTs + 1000, 'after')].map((r) => JSON.stringify(r)).join('\n') +
        '\n',
    );
    for (const slot of [undefined, 'default'])
      expect(queryLogs({ dir: logsDir, slot, errorsOnly: true }).map((r) => r.msg)).toEqual(['after']);
  });

  test('a hosted placement that fails after the device is ready still leaves the launch marker', async () => {
    reserve();
    const { exitCode } = await run(
      { remote: 'mini', json: true },
      {
        prepareHostedIos: async () => ({
          host: { machine: 'mini', connection: { close() {} } },
          choice: hostedDevice,
          session: null,
        }),
        buildIos: async () => makeIosBuildSuccess({ appPath: join(root, 'Fixture.app'), bundleId: 'com.example.app' }),
        placeHostedIos: async (_target, args) => {
          await args.reserved({ ...placement, device: null });
          await args.reserved(placement);
          throw Object.assign(new Error('launch failed'), { code: 'STIM_HOSTING_REFUSED' });
        },
      },
    );
    expect(exitCode).toBe(1);
    expect(buildRecords().filter((r) => r.marker)).toMatchObject([
      { event: 'launch_attempt', remote: true, host: 'mini', deviceId: placement.session },
    ]);
  });

  test('a hosted refusal after the build records the build as failed with its code', async () => {
    reserve();
    const { exitCode } = await run(
      { remote: 'mini', json: true },
      {
        prepareHostedIos: async () => ({
          host: { machine: 'mini', connection: { close() {} } },
          choice: hostedDevice,
          session: null,
        }),
        buildIos: async () => makeIosBuildSuccess({ appPath: join(root, 'Fixture.app'), bundleId: 'com.example.app' }),
        placeHostedIos: async () => {
          throw Object.assign(new Error('mini is unreachable'), { code: 'STIM_HOSTING_REFUSED' });
        },
      },
    );
    expect(exitCode).toBe(1);
    const state = readWorkspaceState(root);
    expect(readLastBuilds(state).ios).toMatchObject({
      status: 'failed',
      errorCode: 'STIM_HOSTING_REFUSED',
      fingerprint: FINGERPRINT,
      cacheHit: false,
    });
    expect(state?.lastIosBuild).toMatchObject({ appPath: join(root, 'Fixture.app'), bundleId: 'com.example.app' });
    expect(readBuildHistory(state).ios?.[0]).toMatchObject({ result: 'failed', errorCode: 'STIM_HOSTING_REFUSED' });
    expect(await errorRecords()).toMatchObject([{ code: 'STIM_HOSTING_REFUSED', msg: /mini is unreachable/ }]);
  });

  test('a missing watcher preserves the restart remedy without claiming a simulator was reserved', async () => {
    reserve();
    const { logs } = await run(
      { remote: 'mini', json: true },
      {
        prepareHostedIos: async () => ({
          host: { machine: 'mini', connection: { close() {} } },
          choice: hostedDevice,
          session: null,
        }),
        placeHostedIos: async () => {
          throw Object.assign(new Error('missing private gateway support'), {
            code: 'STIM_HOSTING_REFUSED',
            remedy: 'Run stim stop; stim start, then retry.',
          });
        },
      },
    );
    expect(parseFirst(logs)).toMatchObject({
      code: 'STIM_HOSTING_REFUSED',
      remedy: 'Run stim stop; stim start, then retry.',
    });
    expect(readWorkspaceState(root)?.ios).toEqual({
      devicePlacement: { decision: 'hosted', machine: 'mini', reason: 'selected explicitly' },
    });
  });

  test('hosted plain output labels a bare runtime as iOS version', async () => {
    reserve();
    const delivered = {
      ...placement,
      agent: {
        driver: 'agent-device',
        remoteConfig: '/tmp/host-config',
        command: 'agent-device <command> --remote-config /tmp/host-config',
      },
    };
    const { logs, stderr } = await run(
      { remote: 'mini', configuration: 'Release' },
      {
        prepareHostedIos: async () => ({
          host: { machine: 'mini', connection: { close() {} } },
          choice: hostedDevice,
          session: null,
        }),
        placeHostedIos: async (_target, args) => {
          args.reserved(delivered);
          return { placement: delivered, launched: true };
        },
      },
    );
    expect(logs.join('\n') + stderr).toContain('(iOS 27.0) on mini');
    expect(logs.join('\n') + stderr).not.toContain('(iOS iOS');
    expect(logs.join('\n')).toContain(delivered.agent.command);
    expect(logs.join('\n')).not.toContain('AGENT_DEVICE_STATE_DIR=');
  });

  test("a hosted Debug launch waits for the app's readiness in the host's copied device log and checks its process", async () => {
    reserve();
    let at = 1000;
    const copied = () => at - 3000;
    const stop = vi.fn<() => void>();
    const processAlive = vi.fn<() => Promise<boolean>>(async () => true);
    const readiness = (ts: number, state: string) => ({
      ts,
      src: 'device',
      platform: 'ios',
      level: 'info',
      msg: `[stim:readiness] ${state}`,
    });
    const { logs, stderr } = await run(
      { remote: 'mini', json: true },
      {
        prepareHostedIos: async () => ({
          host: { machine: 'mini', connection: { close() {} } },
          choice: hostedDevice,
          session: null,
        }),
        placeHostedIos: async (_target, args) => {
          args.reserved(placement);
          return { placement, launched: 'unverified' };
        },
        followHostedLaunchLogs: () => ({
          readDeviceRecords: () =>
            [readiness(1500, 'pending'), readiness(6000, 'ready')].filter((r) => r.ts <= copied()),
          readNativeCrashes: () => [],
          deviceLogsThrough: copied,
          processAlive,
          stop,
        }),
        verifyLaunch: (args) =>
          verifyLaunch({
            ...args,
            since: 1000,
            now: () => at,
            sleep: async (ms) => {
              at += ms;
            },
            readRecords: () => [
              { ts: 1000, src: 'metro', platform: 'ios', event: 'bundle_response_started', requestId: 'app' },
              { ts: 1200, src: 'metro', platform: 'ios', event: 'bundle_response_finished', requestId: 'app' },
            ],
          }),
      },
    );
    expect(stderr).toContain('waiting for app readiness');
    expect(stderr).toContain('app reported ready');
    expect(parseFirst(logs).launched).toBe(true);
    expect(stop).toHaveBeenCalledOnce();
    expect(processAlive).toHaveBeenCalled();
  });

  test('hosted intent starts Metro locally even when tunnel settings are configured', async () => {
    reserve();
    const start = vi.fn<NonNullable<IosDeps['startDevServer']>>(async () => devServerStarted());
    const { logs, exitCode, stderr } = await run(
      { remote: 'mini', json: true },
      {
        resolveSettings: () => ({
          ios: { remote: 'proxy' },
          android: { remote: 'eas' },
          metro: { tunnel: 'ngrok', publicUrl: 'https://fixture.invalid' },
        }),
        resolveProjectMetro: async () => ({ metro: null }),
        startDevServer: start,
        prepareHostedIos: async () => ({
          host: { machine: 'mini', connection: { close() {} } },
          choice: hostedDevice,
          session: null,
        }),
        placeHostedIos: async (_target, args) => {
          expect(args.metroPort).toBe(8082);
          args.reserved(placement);
          return { placement, launched: 'unverified' };
        },
      },
    );
    expect(exitCode).toBe(null);
    expect(logs).toHaveLength(1);
    expect(start.mock.calls[0]?.[0].remote).toBe(false);
    expect(start.mock.calls[0]?.[0].settings).toMatchObject({
      ios: { remote: undefined },
      android: { remote: undefined },
    });
    expect(stderr).toContain('metro.publicUrl and metro.tunnel are ignored');
  });

  test('an Expo Metro already running on a port the host uses refuses before the build and reservation', async () => {
    reserve();
    let placed = false;
    const { logs, calls } = await run(
      { remote: 'mini', json: true },
      {
        detectIsExpo: () => true,
        hasDevClient: () => true,
        hostedMetroPortProbe: () => async (port: number) => port !== 8082,
        prepareHostedIos: async () => ({
          host: { machine: 'mini', connection: { close() {} } },
          choice: hostedDevice,
          session: null,
        }),
        placeHostedIos: async () => {
          placed = true;
          throw new Error('placed');
        },
      },
    );
    expect(parseFirst(logs)).toMatchObject({
      code: 'STIM_HOSTING_REFUSED',
      message: expect.stringContaining('Port 8082 is in use on mini'),
      remedy: expect.stringContaining('without stim start'),
    });
    expect(placed).toBe(false);
    expect(calls.order).not.toContain('buildIos');
  });

  test('an Expo app without a dev client keeps its random bridge port and skips the host port check', async () => {
    reserve();
    let probed = false;
    const { exitCode } = await run(
      { remote: 'mini', json: true },
      {
        detectIsExpo: () => true,
        hasDevClient: () => false,
        hostedMetroPortProbe: () => {
          probed = true;
          return async () => false;
        },
        prepareHostedIos: async () => ({
          host: { machine: 'mini', connection: { close() {} } },
          choice: hostedDevice,
          session: null,
        }),
        placeHostedIos: async (_target, args) => {
          args.reserved(placement);
          return { placement, launched: 'unverified' };
        },
      },
    );
    expect(exitCode).toBe(null);
    expect(probed).toBe(false);
  });

  test('a hosted named slot records a separate launch target for reload', async () => {
    reserve();
    const { exitCode } = await run(
      { remote: 'mini', slot: 'tablet', json: true },
      {
        prepareHostedIos: async () => ({
          host: { machine: 'mini', connection: { close() {} } },
          choice: hostedDevice,
          session: null,
        }),
        placeHostedIos: async (_target, args) => {
          args.reserved(placement);
          return { placement, launched: 'unverified' };
        },
      },
    );
    expect(exitCode).toBe(null);
    expect(readWorkspaceState(root)?.launches).toMatchObject({ 'ios:tablet': { deviceId: placement.session } });
    expect(readWorkspaceState(root)?.launches?.ios).toBeUndefined();
  });
});

describe('strict remote machine selection', () => {
  const strictChoice = {
    machine: 'mini',
    offer: { capacity: {}, warm: { checkout: false, dependencies: false, build: false } },
  } as offloadClient.OffloadChoice;

  beforeEach(() => {
    setExecutor({ runFile: () => '', runFileQuiet: () => null });
    vi.spyOn(iosDevices, 'simulatorRuntime').mockReturnValue('iOS-27-0');
    vi.spyOn(offloadClient, 'closeOffload').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    resetExecutor();
  });

  function configureMini(paired = true) {
    writeConfigSetting({ scope: 'machine' }, 'remote.machines', ['mini', 'other']);
    if (paired)
      writeFileSync(
        buildMachinesFile(),
        JSON.stringify({
          version: 2,
          machines: [
            {
              machine: 'mini',
              transport: 'tailscale',
              address: 'mini.tail.ts.net',
              deviceId: 'ab12',
              serverKey: 'KKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKA',
              state: 'approved',
              requestedAt: '2026-09-01T00:00:00.000Z',
            },
          ],
        }),
      );
  }

  test.each([
    ['access', 'This machine no longer grants this device build access.', 'stim remote add mini'],
    ['capacity', 'This machine declines the build: no free build slots.', 'mini is not taking builds now'],
    ['draining', 'This machine is stopping.', 'mini is not taking builds now'],
    ['attached', 'Run stim serve outside the agent command.', "Follow mini's message above"],
    [undefined, 'This machine no longer grants this device build access.', 'doctor --fix'],
  ] as const)(
    'uses the %s worker remedy on choice and build.start refusals',
    async (refusalReason, message, remedy) => {
      reserve();
      configureMini();
      const reason = `start: build-busy: ${message}`;
      vi.spyOn(offloadClient, 'chooseBuildMachine').mockImplementation(async ({ onCandidates }) => {
        onCandidates?.([{ machine: 'mini', code: 'unreachable', msg: reason, refusalReason }]);
        return `mini: ${reason}`;
      });
      const result = await run({ remoteBuild: 'mini', json: true });
      const failure = parseFirst(result.logs);
      expect(failure).toMatchObject({ code: 'STIM_OFFLOAD_REFUSED', remedy: expect.stringContaining(remedy) });
      vi.mocked(offloadClient.chooseBuildMachine).mockResolvedValue(strictChoice);
      vi.spyOn(offloadClient, 'offloadBuild').mockResolvedValue({ ok: false, machine: 'mini', reason, refusalReason });
      const started = await run({ remoteBuild: 'mini', json: true });
      const startFailure = parseFirst(started.logs);
      expect(startFailure).toMatchObject({ code: 'STIM_OFFLOAD_REFUSED', remedy: expect.stringContaining(remedy) });
    },
  );

  test.each(['invalid', 'not listed', 'not paired'])(
    'setup refusal %s neither looks up a cache nor records a failed run',
    async (reason) => {
      reserve();
      if (reason === 'not paired') configureMini(false);
      const choose = vi.spyOn(offloadClient, 'chooseBuildMachine');
      const cache = vi.fn<() => never>();
      const build = vi.fn<() => never>();
      const slot = vi.fn<() => never>();
      const recordStats = vi.fn<typeof recordRunStats>();
      const result = await run(
        { remoteBuild: reason === 'invalid' ? '' : 'mini', json: true },
        { resolveBuild: cache, buildIos: build, acquireBuildSlot: slot, recordStats },
      );
      expect(parseFirst(result.logs).code).toBe(reason === 'invalid' ? 'STIM_BAD_ARG' : 'STIM_OFFLOAD_REFUSED');
      expect(parseFirst(result.logs).remedy).toMatch(
        reason === 'not listed' ? /^(?!.*doctor --fix).*stim remote add mini/ : /./,
      );
      expect(cache).not.toHaveBeenCalled();
      expect(choose).not.toHaveBeenCalled();
      expect(build).not.toHaveBeenCalled();
      expect(slot).not.toHaveBeenCalled();
      expect(recordStats).not.toHaveBeenCalled();
      expect(readLastBuilds(readWorkspaceState(root)).ios).toBeUndefined();
    },
  );

  test.each(['auto', 'local'])(
    'a named worker refusal preserves provider context when the configured build placement is %s',
    async (mode) => {
      reserve();
      configureMini();
      writeConfigSetting({ scope: 'machine' }, 'remote.build', mode);
      const choose = vi
        .spyOn(offloadClient, 'chooseBuildMachine')
        .mockResolvedValue('mini: it turned this machine away');
      const build = vi.fn<() => never>();
      const slot = vi.fn<() => never>();
      const result = await run({ remoteBuild: 'mini', json: true }, { buildIos: build, acquireBuildSlot: slot });
      expect(parseFirst(result.logs).code).toBe('STIM_OFFLOAD_REFUSED');
      expect(result.stderr).toContain('mini: it turned this machine away');
      expect(build).not.toHaveBeenCalled();
      expect(slot).not.toHaveBeenCalled();
      expect(readLastBuilds(readWorkspaceState(root)).ios).toMatchObject({
        status: 'failed',
        errorCode: 'STIM_OFFLOAD_REFUSED',
        buildMachine: 'mini',
      });
      expect(choose).toHaveBeenCalledWith(
        expect.objectContaining({
          selected: 'mini',
          machines: [expect.objectContaining({ machine: 'mini', state: 'approved' })],
          target: expect.objectContaining({ platform: 'ios', runtime: 'iOS-27-0' }),
        }),
      );
    },
  );

  test('automatic placement with local excluded refuses remote failure and still permits a cache hit', async () => {
    reserve();
    configureMini();
    writeConfigSetting({ scope: 'machine' }, 'remote.buildPoolDisabled', ['local']);
    vi.spyOn(offloadClient, 'chooseBuildMachine').mockResolvedValue('mini: offline');
    const build = vi.fn<() => never>();
    const slot = vi.fn<() => never>();
    const result = await run({ remoteBuild: 'auto', json: true }, { buildIos: build, acquireBuildSlot: slot });
    expect(parseFirst(result.logs).code).toBe('STIM_OFFLOAD_REFUSED');
    expect(build).not.toHaveBeenCalled();
    expect(slot).not.toHaveBeenCalled();
    const path = join(root, 'cached.app');
    mkdirSync(path, { recursive: true });
    const cached = await run({ remoteBuild: 'auto' }, { resolveBuild: () => path, buildIos: build });
    expect(cached.exitCode).toBeNull();
    expect(build).not.toHaveBeenCalled();

    writeConfigSetting({ scope: 'machine' }, 'remote.buildPoolDisabled', []);
    const here = await run({ remoteBuild: 'remote', json: true });
    expect(here.exitCode).toBeNull();
    expect(here.stderr).toContain('mini: offline -> building here');
    expect(here.calls.order).toContain('buildIos');
  });

  test.each(['sync failed', 'start: build-busy: no free build slots'])(
    'remote %s never falls back to xcodebuild',
    async (reason) => {
      reserve();
      configureMini();
      vi.spyOn(offloadClient, 'chooseBuildMachine').mockResolvedValue(strictChoice);
      vi.spyOn(offloadClient, 'offloadBuild').mockResolvedValue({ ok: false, machine: 'mini', reason });
      const build = vi.fn<() => never>();
      const slot = vi.fn<() => never>();
      const result = await run({ remoteBuild: 'mini', json: true }, { buildIos: build, acquireBuildSlot: slot });
      expect(parseFirst(result.logs).code).toBe('STIM_OFFLOAD_REFUSED');
      expect(result.stderr).toContain(reason);
      expect(parseFirst(result.logs).remedy).toContain('doctor --fix');
      expect(build).not.toHaveBeenCalled();
      expect(slot).not.toHaveBeenCalled();
      expect(readLastBuilds(readWorkspaceState(root)).ios?.errorCode).toBe('STIM_OFFLOAD_REFUSED');
    },
  );

  test('a named machine whose build failed on its corrupt compilation cache fails with that code and a rerun remedy', async () => {
    reserve();
    configureMini();
    const choice = {
      machine: 'mini',
      offer: { capacity: {}, warm: { checkout: false, dependencies: false, build: false } },
    } as offloadClient.OffloadChoice;
    vi.spyOn(offloadClient, 'chooseBuildMachine').mockResolvedValue(choice);
    const message = 'The shared compilation cache at /w/cas was corrupt. Stim emptied it.';
    vi.spyOn(offloadClient, 'offloadBuild').mockResolvedValue({
      ok: false,
      machine: 'mini',
      reason: `STIM_COMPILATION_CACHE_CORRUPT: ${message}`,
      compilationCacheCorrupt: message,
    });
    const build = vi.fn<() => never>();
    const result = await run({ remoteBuild: 'mini', json: true }, { buildIos: build });
    const failure = parseFirst(result.logs);
    expect(failure).toMatchObject({ code: 'STIM_COMPILATION_CACHE_CORRUPT', message: `mini: ${message}` });
    expect(failure.remedy).toContain('Run the same command again');
    expect(build).not.toHaveBeenCalled();
    expect(readLastBuilds(readWorkspaceState(root)).ios?.errorCode).toBe('STIM_COMPILATION_CACHE_CORRUPT');
  });

  test('a named machine that is busy refuses with a capacity remedy', async () => {
    reserve();
    configureMini();
    vi.spyOn(offloadClient, 'chooseBuildMachine').mockImplementation(async ({ onCandidates }) => {
      onCandidates?.([{ machine: 'mini', code: 'busy', msg: 'busy (no free build slots)' }]);
      return 'mini: busy (no free build slots)';
    });
    const result = await run({ remoteBuild: 'mini', json: true });
    const failure = parseFirst(result.logs);
    expect(failure).toMatchObject({
      code: 'STIM_OFFLOAD_REFUSED',
      remedy:
        'mini is not taking builds now; the reason above says why. Run the same command again once it accepts builds, or rerun with --remote-build auto or local to build elsewhere.',
    });
    expect(failure.remedy).not.toContain('doctor --fix');
  });

  test('a named machine whose toolchain differs refuses before prebuild and pod install', async () => {
    reserve();
    configureMini();
    vi.spyOn(offloadClient, 'offloadCheck').mockReturnValue(async () => ({
      capacity: null,
      problems: [
        {
          code: 'xcode',
          reason: 'Xcode 26.4 there, Xcode 27.1 here',
          commands: ['xcodes install 27.1'],
          lead: 'install Xcode 27.1',
        },
        { code: 'busy', reason: 'busy (load)' },
      ],
    }));
    const choose = vi.spyOn(offloadClient, 'chooseBuildMachine');
    const result = await run({ remoteBuild: 'mini', json: true });
    const failure = parseFirst(result.logs);
    expect(failure).toMatchObject({ code: 'STIM_OFFLOAD_REFUSED', message: 'mini: Xcode 26.4 there, Xcode 27.1 here' });
    expect(failure.remedy).toContain('On mini, install Xcode 27.1:\nxcodes install 27.1');
    expect(result.calls.order).not.toContain('runPrebuild');
    expect(result.calls.order).not.toContain('runPodInstall');
    expect(choose).not.toHaveBeenCalled();
  });

  const miniChoice = () =>
    ({
      machine: 'mini',
      offer: { capacity: {}, warm: { checkout: false, dependencies: false, build: false } },
    }) as offloadClient.OffloadChoice;

  test('a pod install that fails on the worker builds here in remote and stops a named machine with the install command', async () => {
    reserve();
    configureMini();
    vi.spyOn(offloadClient, 'offloadCheck').mockReturnValue(async () => ({ capacity: null, problems: [] }));
    vi.spyOn(offloadClient, 'chooseBuildMachine').mockResolvedValue(miniChoice());
    vi.spyOn(offloadClient, 'offloadBuild').mockResolvedValue({
      ok: false,
      machine: 'mini',
      reason: workerFailureReason('pods-failed', POD_MISSING_REASON),
    });
    const fallback = await run({ remoteBuild: 'remote', json: true });
    expect(fallback.exitCode).toBeNull();
    expect(fallback.stderr).toContain('building here');
    expect(fallback.calls.order).toContain('buildIos');

    const named = await run({ remoteBuild: 'mini', json: true });
    const failure = parseFirst(named.logs);
    expect(failure.code).toBe('STIM_OFFLOAD_REFUSED');
    expect(failure.remedy).toContain('On mini, install CocoaPods');
    expect(failure.remedy).toContain('brew install cocoapods');
  });

  test('a build that fails on the worker points at its relayed build log, for a named machine and under remote-only', async () => {
    reserve();
    configureMini();
    vi.spyOn(offloadClient, 'offloadCheck').mockReturnValue(async () => ({ capacity: null, problems: [] }));
    vi.spyOn(offloadClient, 'chooseBuildMachine').mockResolvedValue(miniChoice());
    vi.spyOn(offloadClient, 'offloadBuild').mockResolvedValue({
      ok: false,
      machine: 'mini',
      reason: workerFailureReason('STIM_BUILD_FAILED', "Cannot find 'Foo' in scope"),
    });
    const remedy =
      'Fix what the message reports, or what `stim logs --source build` shows from mini when the build wrote output there, then run the same command again, or rerun with --remote-build local.';
    for (const remoteBuild of ['mini', 'remote-only']) {
      const failure = parseFirst((await run({ remoteBuild, json: true })).logs);
      expect(failure).toMatchObject({ code: 'STIM_OFFLOAD_REFUSED', remedy });
    }
  });

  function offloadedRelease(cacheHit: boolean, builtFingerprint?: string) {
    const artifactPath = join(root, 'fetched.app');
    mkdirSync(artifactPath, { recursive: true });
    const choose = vi.spyOn(offloadClient, 'chooseBuildMachine').mockResolvedValue({
      machine: 'mini',
      offer: { capacity: {}, warm: { checkout: false, dependencies: false, build: false } },
    } as offloadClient.OffloadChoice);
    vi.spyOn(offloadClient, 'offloadBuild').mockResolvedValue({
      ok: true,
      machine: 'mini',
      artifactPath,
      serverKey: 'w'.repeat(43),
      ...(builtFingerprint ? { builtFingerprint } : {}),
      ...(cacheHit && { cacheHit }),
      compilationCache: { status: 'not-run', hits: null, cacheableTasks: null, hitRatePercent: null },
      ccache: { status: 'not-run', hits: null, misses: null, hitRatePercent: null },
      timings: {
        offerMs: 0,
        syncMs: 0,
        workerMs: 10,
        fetchMs: 0,
        totalMs: 10,
        worker: {},
        uploadedBytes: 0,
        artifactBytes: 0,
      },
    });
    return choose;
  }

  describe('on a linux host', () => {
    const device: HostedIosPlacement['device'] = {
      udid: '12345678-1234-1234-1234-123456789abc',
      name: 'iPhone 17 Pro',
      runtime: '27.0',
      deviceType: 'iPhone 17 Pro',
      deviceTypeId: 'iphone',
      runtimeId: 'ios27',
      architecture: 'x86_64',
    };
    const hosted: HostedIosPlacement = {
      machine: 'mini',
      selected: 'mini',
      session: '23456789-1234-1234-1234-123456789abc',
      appAttempt: 'attempt',
      device,
      agent: { driver: 'none', setting: 'hosting.agentDriver' },
    };
    const linux: LooseDeps = {
      hostPlatform: () => 'linux',
      planPrebuild: () => 'generate',
      prepareHostedIos: async () => ({
        host: { machine: 'mini', connection: { close() {} } },
        choice: device,
        session: null,
      }),
      placeHostedIos: async (_target, args) => {
        args.reserved(hosted);
        return { placement: hosted, launched: 'unverified' };
      },
    };
    const hostRefusal = { code: 'STIM_BUILD_FAILED', remedy: expect.stringContaining('--remote-build <mac>') };

    beforeEach(() => {
      vi.spyOn(planPlacement, 'planHostedDevice').mockResolvedValue({
        kind: 'hosted',
        choice: device,
        placement: 'on mini',
      });
    });

    test.each(['local', 'auto', 'remote'])(
      'a %s build with no paired Mac refuses before prebuild, and the plan agrees',
      async (remoteBuild) => {
        reserve();
        const result = await run({ json: true, remote: 'mini', remoteBuild }, linux);
        expect(result.exitCode).toBe(1);
        for (const step of ['runPrebuild', 'buildIos']) expect(result.calls.order).not.toContain(step);
        expect(parseFirst(result.logs)).toMatchObject(hostRefusal);

        const plan = await run({ plan: true, json: true, remote: 'mini', remoteBuild }, linux);
        expect(parseFirst(plan.logs)).toMatchObject({ outcome: null, refusal: hostRefusal });
      },
    );

    test('an automatic build goes to the paired Mac, and the plan says so', async () => {
      reserve();
      configureMini();
      const choose = offloadedRelease(false);
      const result = await run({ json: true, remote: 'mini' }, linux);
      expect(result.exitCode).toBeNull();
      expect(choose.mock.calls[0]?.[0]).toMatchObject({ selected: 'auto', cacheOnly: false, localEnabled: false });
      expect(offloadClient.offloadBuild).toHaveBeenCalledTimes(1);
      expect(result.calls.order).not.toContain('buildIos');
      expect(parseFirst(result.logs)).toMatchObject({ builtOn: 'mini', offloadedTo: 'mini' });

      const plan = parseFirst((await run({ plan: true, json: true, remote: 'mini' }, linux)).logs);
      expect(plan).toMatchObject({ outcome: 'cold', buildPlacement: { preference: 'auto' } });
      expect(plan.buildPlacement.reason).toContain('approved Mac');
      expect(plan.refusal).toBeUndefined();
    });

    test('an automatic build the paired Mac declines refuses with its reason and compiles nothing', async () => {
      reserve();
      configureMini();
      offloadedRelease(false).mockResolvedValue('mini: offline');
      const result = await run({ json: true, remote: 'mini' }, linux);
      expect(result.exitCode).toBe(1);
      expect(result.calls.order).not.toContain('buildIos');
      expect(result.stderr).not.toContain('building here');
      expect(parseFirst(result.logs)).toMatchObject({
        code: 'STIM_OFFLOAD_REFUSED',
        message: expect.stringContaining('mini: offline'),
        remedy: hostRefusal.remedy,
      });
    });

    test('macOS still builds here when the paired Mac does not take a remote build', async () => {
      reserve();
      configureMini();
      const choose = offloadedRelease(false).mockResolvedValue('mini: offline');
      const mac: LooseDeps = { ...linux, hostPlatform: () => 'darwin' };
      const result = await run({ json: true, remote: 'mini', remoteBuild: 'remote' }, mac);
      expect(result.exitCode).toBeNull();
      expect(choose.mock.calls[0]?.[0]).not.toHaveProperty('localEnabled');
      expect(result.calls.order).toContain('buildIos');

      const plan = parseFirst((await run({ plan: true, json: true, remote: 'mini', remoteBuild: 'remote' }, mac)).logs);
      expect(plan.refusal).toBeUndefined();
      expect(plan.buildPlacement.reason).toContain('local fallback');
    });
  });

  test('stores an offloaded post-pods artifact only under the worker fingerprint', async () => {
    reserve();
    configureMini();
    const afterPods = 'b'.repeat(64);
    offloadedRelease(false, afterPods);
    const store = vi.fn<Required<IosDeps>['storeBuild']>(async (_platform, _key, path) => path);
    const uploads: Array<{ key: string }> = [];
    const result = await run(
      { remoteBuild: 'mini', configuration: 'Release', json: true },
      {
        storeBuild: store,
        resolveCacheProviderConfig: () => ({ provider: './cache.cjs', options: {}, baseDir: root }),
        loadCacheProvider: async () => ({
          name: './cache.cjs',
          provider: {
            builds: {
              resolve: () => null,
              store: (input: { key: string }) => {
                uploads.push(input);
              },
            },
          },
        }),
        buildIos: () => {
          throw new Error('unexpected local compile');
        },
      },
    );
    expect(result.exitCode).toBeNull();
    expect(store).toHaveBeenCalledTimes(1);
    expect(store.mock.calls[0]?.[1]).toContain(afterPods);
    expect(store.mock.calls[0]?.[1]).not.toContain(FINGERPRINT);
    expect(uploads).toEqual([]);
    expect(readWorkspaceState(root)?.lastBuild).toMatchObject({
      fingerprint: afterPods,
      cacheKey: expect.stringContaining(afterPods),
    });
  });

  test('does not store a named worker build that refuses changed native inputs', async () => {
    reserve();
    configureMini();
    offloadedRelease(false);
    vi.mocked(offloadClient.offloadBuild).mockResolvedValue({
      ok: false,
      machine: 'mini',
      reason: workerFailureReason('fingerprint-mismatch', 'Podfile changed'),
    });
    const store = vi.fn<Required<IosDeps>['storeBuild']>();
    const uploads: unknown[] = [];
    const result = await run(
      { remoteBuild: 'mini', json: true },
      {
        storeBuild: store,
        resolveCacheProviderConfig: () => ({ provider: './cache.cjs', options: {}, baseDir: root }),
        loadCacheProvider: async () => ({
          name: './cache.cjs',
          provider: {
            builds: {
              resolve: () => null,
              store: (input: unknown) => {
                uploads.push(input);
              },
            },
          },
        }),
      },
    );
    expect(result.exitCode).not.toBeNull();
    expect(store).not.toHaveBeenCalled();
    expect(uploads).toEqual([]);
  });

  test('a changed full fingerprint refuses the offload inputs before transfer', async () => {
    reserve();
    configureMini();
    const choose = offloadedRelease(false);
    let observed: unknown;
    vi.mocked(offloadClient.offloadBuild).mockImplementation(async ({ fingerprintInputs }) => {
      observed = await fingerprintInputs?.();
      return { ok: false, machine: 'mini', reason: 'the native inputs changed before offload' };
    });
    let count = 0;
    const store = vi.fn<Required<IosDeps>['storeBuild']>();
    const result = await run(
      { remoteBuild: 'mini', json: true },
      {
        fingerprint: async () => iosFingerprint(count++ === 0 ? FINGERPRINT : 'b'.repeat(64)),
        storeBuild: store,
      },
    );
    expect(observed).toMatchObject({ uncertain: 'the native inputs changed before offload' });
    expect(choose.mock.calls[0]?.[0]).not.toHaveProperty('reactNativeArtifact');
    expect(count).toBe(2);
    expect(result.exitCode).not.toBeNull();
    expect(store).not.toHaveBeenCalled();
  });

  test('a verified peer query reuses its preflight for the worker', async () => {
    reserve();
    configureMini();
    mkdirSync(join(root, '.git'));
    const choose = offloadedRelease(false);
    const offload = vi.mocked(offloadClient.offloadBuild);
    const original = offload.getMockImplementation();
    assert(original);
    let count = 0;
    let counts: number[] = [];
    let inputs: unknown;
    offload.mockImplementation(async (args) => {
      counts = [count];
      inputs = await args.fingerprintInputs?.();
      counts.push(count);
      return original(args);
    });
    const result = await run(
      { remoteBuild: 'mini', json: true },
      {
        fingerprint: async () => {
          count++;
          return iosFingerprint(FINGERPRINT);
        },
        storeBuild: (_platform, _key, path) => path,
      },
    );
    expect(result.exitCode).toBeNull();
    expect(choose.mock.calls[0]?.[0]).toHaveProperty('reactNativeArtifact');
    expect(inputs).toMatchObject({ schema: FINGERPRINT_SCHEMA });
    expect(counts).toEqual([2, 2]);
  });

  test.each([
    ['failed the build', false],
    ['declined the build', true],
  ] as const)('a worker that %s with every slot here full falls back to EAS Build: %s', async (outcome, fallsBack) => {
    reserve();
    configureMini();
    writeConfigSetting({ scope: 'machine' }, 'remote.easBuildFallback', 'development-simulator');
    vi.spyOn(offloadClient, 'offloadPlacement').mockReturnValue({
      offload: true,
      code: 'this-mac-busy',
      reason: 'fixture',
    });
    vi.spyOn(offloadClient, 'chooseBuildMachine').mockResolvedValue(
      outcome === 'failed the build' ? strictChoice : 'mini: busy (no free build slots)',
    );
    vi.spyOn(offloadClient, 'offloadBuild').mockResolvedValue({ ok: false, machine: 'mini', reason: 'compile failed' });
    const buildOnEas = vi.spyOn(easBuild, 'buildOnEas').mockResolvedValue({
      ok: false,
      code: 'STIM_EAS_UNAVAILABLE',
      message: 'fixture',
      remedy: 'fixture',
    });
    const result = await run(
      { json: true },
      {
        detectIsExpo: () => true,
        devClientScheme: () => 'exp+fixture',
        getConcurrencyLimits: () => ({ maxBuilds: 1, maxDevices: 0 }),
        acquireBuildSlot: async (args) => {
          if (args.ceilingMs === 0) throw new BuildSlotCapacityError('all 1 build slots are taken', 'retry');
          return { acquired: true, unlimited: true };
        },
      },
    );
    expect(buildOnEas).toHaveBeenCalledTimes(fallsBack ? 1 : 0);
    expect(result.calls.order).toContain('buildIos');
  });

  test('an unverified cache-only iOS candidate never queries a peer', async () => {
    reserve();
    configureMini();
    vi.spyOn(offloadClient, 'offloadPlacement').mockReturnValue({
      offload: false,
      code: 'this-mac-free',
      reason: 'fixture',
    });
    const choose = vi.spyOn(offloadClient, 'chooseBuildMachine');
    let count = 0;
    const result = await run(
      { json: true },
      {
        fingerprint: async () => iosFingerprint(count++ === 0 ? FINGERPRINT : 'b'.repeat(64)),
      },
    );
    expect(result.exitCode).toBeNull();
    expect(choose).not.toHaveBeenCalled();
    expect(result.calls.order).toContain('buildIos');
  });

  test.each([
    ['plain', false],
    ['plain', true],
    ['class', false],
    ['class', true],
  ] as const)('iOS peer preflight preserves %s cleanup refusal when cancelled=%s', async (kind, cancel) => {
    reserve();
    configureMini();
    const choose = vi.spyOn(offloadClient, 'chooseBuildMachine');
    const controller = new AbortController();
    const diagnostic = vi.fn<() => never>(() => {
      throw new Error('diagnostic output failed');
    });
    const context = testContext({
      signal: controller.signal,
      output: (_stream, line) => {
        if (line.includes('Run statistics could not be recorded')) diagnostic();
      },
    });
    const failure =
      kind === 'plain'
        ? { code: 'STIM_CLAIM_UNAVAILABLE', reportCleanup: true, message: 'unverified cleanup' }
        : new WorkspaceProcessCleanupError([], 'unverified cleanup', 'Inspect the child.');
    let count = 0;
    const { deps, calls } = harness({
      recordStats: () => {
        throw new Error('stats failed');
      },
      ensureOwnedDevice: async ({ flags }) => {
        const policy = flags?.deviceSlotWait;
        policy?.waitingFor?.({
          kind: 'device-slot',
          inUse: 1,
          max: 1,
          since: new Date().toISOString(),
          position: 1,
          resource: 'booted devices',
        });
        const created = new Promise<never>((_resolve, reject) => {
          policy?.signal?.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
        });
        return { owned: true, creating: { runtimeId: 'com.apple.CoreSimulator.SimRuntime.iOS-27-0', created } };
      },
      fingerprint: async () => {
        if (count++ === 0) return iosFingerprint(FINGERPRINT);
        if (cancel) controller.abort();
        throw failure;
      },
    });
    await expect(runIosOperation(context, root, { remoteBuild: 'mini', json: true }, deps as IosDeps)).rejects.toBe(
      failure,
    );
    expect(choose).not.toHaveBeenCalled();
    expect(calls.order).not.toContain('buildIos');
    expect(diagnostic).toHaveBeenCalledOnce();
  });

  test('a non-Debug cache miss builds on a named machine and installs its app with the JS it bundled', async () => {
    reserve();
    configureMini();
    offloadedRelease(false);
    const store = vi.fn<Required<IosDeps>['storeBuild']>(async (_platform, _key, path) => path);
    const result = await run(
      { remoteBuild: 'mini', configuration: 'Release', json: true },
      {
        storeBuild: store,
        buildIos: () => {
          throw new Error('unexpected local compile');
        },
      },
    );
    expect(result.exitCode).toBeNull();
    expect(result.calls.order).not.toContain('swapJsBundle');
    const options = store.mock.calls[0]?.[3];
    expect(typeof options === 'object' && options.overwrite).toBe(true);
    expect(readLastBuilds(readWorkspaceState(root)).ios).toMatchObject({ builtOn: 'mini', status: 'ok' });
  });

  test("a non-Debug app from a machine's artifact cache gets this workspace's JS before install", async () => {
    reserve();
    configureMini();
    offloadedRelease(true);
    const result = await run(
      { remoteBuild: 'mini', configuration: 'Release', json: true },
      {
        storeBuild: (_platform, _key, path) => path,
        buildIos: () => {
          throw new Error('unexpected local compile');
        },
      },
    );
    expect(result.exitCode).toBeNull();
    expect(result.calls.args.swapJsBundle.cachedAppPath).toBe(join(root, 'fetched.app'));
    expect(result.calls.order.indexOf('installIosApp')).toBeGreaterThan(result.calls.order.indexOf('swapJsBundle'));
  });

  test('a client without Xcode rebuilds a cached Release app on the machine instead of swapping its JS', async () => {
    reserve();
    configureMini();
    offloadedRelease(false);
    const cached = join(root, 'cached.app');
    mkdirSync(cached, { recursive: true });
    const result = await run(
      { remoteBuild: 'mini', configuration: 'Release', json: true },
      {
        resolveBuild: () => cached,
        storeBuild: (_platform, _key, path) => path,
        iosToolchain: async () => ({
          stimBuild: 'fixture',
          compat: 2,
          arch: 'arm64',
          xcode: null,
          simulatorSdk: null,
          cocoapods: null,
        }),
        buildIos: () => {
          throw new Error('unexpected local compile');
        },
      },
    );
    expect(result.exitCode).toBeNull();
    expect(result.calls.order).not.toContain('swapJsBundle');
    expect(offloadClient.offloadBuild).toHaveBeenCalled();
  });

  test.each([
    { configuration: 'Debug', asks: true },
    { configuration: 'Release', asks: false },
  ])('a $configuration miss asks machines for a cached app built elsewhere: $asks', async ({ configuration, asks }) => {
    reserve();
    configureMini();
    if (asks) mkdirSync(join(root, '.git'));
    const choose = offloadedRelease(false);
    await run(
      { remoteBuild: 'mini', configuration, json: true },
      {
        storeBuild: (_platform, _key, path) => path,
        buildIos: () => {
          throw new Error('unexpected local compile');
        },
      },
    );
    expect(choose).toHaveBeenCalled();
    expect(choose.mock.calls[0]?.[0].reactNativeArtifact !== undefined).toBe(asks);
  });

  test.each([
    { configuration: 'Release', sent: true },
    { configuration: 'Debug', sent: false },
  ])('an Expo $configuration offload sends the gitignored .env.production: $sent', async ({ configuration, sent }) => {
    reserve();
    configureMini();
    offloadedRelease(false);
    mkdirSync(join(root, '.git'));
    writeFileSync(join(root, '.env.production'), 'EXPO_PUBLIC_API=https://api.example.com\n');
    await run(
      { remoteBuild: 'mini', configuration, json: true },
      {
        detectIsExpo: () => true,
        fingerprint: async (_root, _target, options) =>
          iosFingerprint(FINGERPRINT, {
            inputs:
              options.embedMode === 'production'
                ? [{ name: '.env.production', kind: 'file', hash: 'a'.repeat(64) }]
                : [],
          }),
        storeBuild: (_platform, _key, path) => path,
        buildIos: () => {
          throw new Error('unexpected local compile');
        },
      },
    );
    const inputs = await vi.mocked(offloadClient.offloadBuild).mock.calls[0]?.[0].fingerprintInputs?.();
    assert(inputs && !('uncertain' in inputs));
    expect(inputs.ignored.includes(join(root, '.env.production'))).toBe(sent);
  });

  test('a listed paired named cache hit contacts no worker and records no compilation', async () => {
    reserve();
    configureMini();
    writeConfigSetting({ scope: 'machine' }, 'remote.machines', ['mini:7443']);
    const credentials = JSON.parse(readFileSync(buildMachinesFile(), 'utf8'));
    credentials.machines[0].machine = 'mini:7443';
    writeFileSync(buildMachinesFile(), JSON.stringify(credentials));
    const choose = vi.spyOn(offloadClient, 'chooseBuildMachine');
    const path = join(root, 'cached.app');
    mkdirSync(path, { recursive: true });
    const build = vi.fn<() => never>();
    const result = await run({ remoteBuild: 'Mini' }, { resolveBuild: () => path, buildIos: build });
    expect(result.exitCode).toBeNull();
    expect(choose).not.toHaveBeenCalled();
    expect(build).not.toHaveBeenCalled();
    const report = readLastBuilds(readWorkspaceState(root)).ios;
    expect(report).toMatchObject({ buildMachine: 'mini:7443', cacheHit: 'local' });
    expect(report?.builtOn).toBeUndefined();
  });

  test.each([null, 'Release'])(
    'local overrides force mode for %s and records the actual local compile',
    async (configuration) => {
      reserve();
      configureMini();
      writeConfigSetting({ scope: 'machine' }, 'remote.build', 'remote');
      const choose = vi.spyOn(offloadClient, 'chooseBuildMachine');
      const result = await run({ remoteBuild: 'local', configuration });
      expect(result.exitCode).toBeNull();
      expect(result.calls.order).toContain('buildIos');
      expect(choose).not.toHaveBeenCalled();
      expect(readLastBuilds(readWorkspaceState(root)).ios).toMatchObject({ buildMachine: 'local', builtOn: 'here' });
    },
  );

  test('auto builds a Release cache miss here while idle without contacting a paired worker', async () => {
    reserve();
    configureMini();
    vi.spyOn(sharedState, 'machineCapacity').mockReturnValue({
      cpus: 10,
      loadPerCore: 0.1,
      builds: 0,
      maxBuilds: 3,
      maxLoadPerCore: 2,
    });
    writeConfigSetting({ scope: 'machine' }, 'remote.build', 'remote');
    const choose = vi.spyOn(offloadClient, 'chooseBuildMachine');
    const result = await run({ remoteBuild: 'auto', configuration: 'Release' });
    expect(result.exitCode).toBeNull();
    expect(result.calls.order).toContain('buildIos');
    expect(choose).not.toHaveBeenCalled();
    expect(readLastBuilds(readWorkspaceState(root)).ios).toMatchObject({ buildMachine: 'auto', builtOn: 'here' });
  });

  test('an unexpected artifact preparation error keeps its existing handling under strict placement', async () => {
    reserve();
    configureMini();
    const error = new Error('unexpected prebuild planning failure');
    const build = vi.fn<() => never>();
    await expect(
      run(
        { remoteBuild: 'mini' },
        {
          planPrebuild: () => {
            throw error;
          },
          buildIos: build,
        },
      ),
    ).rejects.toBe(error);
    expect(build).not.toHaveBeenCalled();
  });

  test.each(['stored', 'store failure', 'checkout changed', 'cancelled'])(
    'a strict fetched artifact is %s without a local compile',
    async (scenario) => {
      reserve();
      configureMini();
      const choice = {
        machine: 'mini',
        offer: { capacity: {}, warm: { checkout: false, dependencies: false, build: false } },
      } as offloadClient.OffloadChoice;
      vi.spyOn(offloadClient, 'chooseBuildMachine').mockResolvedValue(choice);
      const artifactPath = join(root, 'fetched.app');
      mkdirSync(artifactPath);
      let built = false;
      vi.spyOn(offloadClient, 'offloadBuild').mockImplementation(async ({ onEnter }) => {
        onEnter('compile');
        built = true;
        mkdirSync(join(workspaceDir(root), 'offload', 'ios'), { recursive: true });
        return {
          ok: true,
          machine: 'mini',
          artifactPath,
          compilationCache: { status: 'not-run' },
          ccache: { status: 'not-run' },
          timings: {
            offerMs: 0,
            syncMs: 0,
            workerMs: 10,
            fetchMs: 0,
            totalMs: 10,
            worker: {},
            uploadedBytes: 0,
            artifactBytes: 0,
          },
        } as Extract<offloadClient.OffloadOutcome, { ok: true }>;
      });
      const compile = vi.fn<() => never>();
      const slot = vi.fn<() => never>();
      const store = vi.fn<(_platform: string, _key: string, path: string) => string>((_platform, _key, path) => {
        if (scenario === 'store failure') throw new Error('disk full');
        if (scenario === 'cancelled') {
          const [claim] = readClaimSet(join(workspaceDir(root), 'native-run.lock')).live;
          assert(claim);
          requestNativeRunCancel(root, claim.claimId);
          process.emit('SIGINT');
          throw new Error('copy stopped');
        }
        return path;
      });
      const fingerprint = async () =>
        iosFingerprint(scenario === 'checkout changed' && built ? 'b'.repeat(64) : FINGERPRINT);
      const result = await run(
        { remoteBuild: 'mini', json: true },
        { fingerprint, storeBuild: store, buildIos: compile, acquireBuildSlot: slot },
      );
      expect(result.exitCode).toBe(scenario === 'stored' ? null : scenario === 'cancelled' ? 130 : 1);
      expect(result.stderr).toContain(
        scenario === 'stored'
          ? 'built on mini'
          : scenario === 'cancelled'
            ? 'cancelled'
            : scenario === 'store failure'
              ? 'disk full'
              : 'checkout here changed',
      );
      expect(compile).not.toHaveBeenCalled();
      expect(slot).not.toHaveBeenCalled();
      expect(result.logs).toHaveLength(1);
      expect(parseFirst(result.logs).code).toBe(
        scenario === 'stored' ? undefined : scenario === 'cancelled' ? 'STIM_CANCELLED' : 'STIM_OFFLOAD_REFUSED',
      );
      expect(existsSync(join(workspaceDir(root), 'offload', 'ios'))).toBe(false);
      const report = readLastBuilds(readWorkspaceState(root)).ios;
      expect(report).toMatchObject({
        buildMachine: 'mini',
        builtOn: 'mini',
        status: scenario === 'stored' ? 'ok' : 'failed',
      });
      expect(store).toHaveBeenCalledTimes(scenario === 'checkout changed' ? 0 : 1);
    },
  );

  test('an app the machine built under the fingerprint after its pod install is stored only under that key', async () => {
    reserve();
    configureMini();
    const after = 'b'.repeat(40);
    vi.spyOn(offloadClient, 'chooseBuildMachine').mockResolvedValue({
      machine: 'mini',
      offer: { capacity: {}, warm: { checkout: false, dependencies: false, build: false } },
    } as offloadClient.OffloadChoice);
    const artifactPath = join(root, 'fetched.app');
    mkdirSync(artifactPath);
    vi.spyOn(offloadClient, 'offloadBuild').mockResolvedValue({
      ok: true,
      machine: 'mini',
      artifactPath,
      serverKey: 'w'.repeat(43),
      builtFingerprint: after,
      compilationCache: { status: 'not-run', hits: null, cacheableTasks: null, hitRatePercent: null },
      ccache: { status: 'not-run', hits: null, misses: null, hitRatePercent: null },
      timings: {
        offerMs: 0,
        syncMs: 0,
        workerMs: 10,
        fetchMs: 0,
        totalMs: 10,
        worker: {},
        uploadedBytes: 0,
        artifactBytes: 0,
      },
    });
    const store = vi.fn<(_platform: string, key: string, path: string, options?: unknown) => string>(
      (_platform, _key, path) => path,
    );
    const result = await run(
      { remoteBuild: 'mini', json: true },
      {
        storeBuild: store,
        buildIos: () => {
          throw new Error('unexpected local compile');
        },
      },
    );
    expect(result.exitCode).toBeNull();
    const keys = store.mock.calls.map(([, key]) => key);
    expect(keys).toEqual([expect.stringContaining(after)]);
    expect(keys[0]).not.toContain(FINGERPRINT);
    const lookupKey = buildCacheKey('ios', after, { isSimulator: true, arch: 'arm64' });
    expect(keys[0]).not.toBe(lookupKey);
    expect(keys[0]).toBe(workerScopedKey(lookupKey, 'w'.repeat(43), root));
    expect(store.mock.calls[0]?.[3]).toMatchObject({ origin: { machine: 'mini', serverKey: 'w'.repeat(43) } });
    expect(result.stderr).toContain('a3f9b1.. -> bbbbbb.. (as mini built it)');
    expect(readLastBuilds(readWorkspaceState(root)).ios).toMatchObject({ fingerprint: after, status: 'ok' });
  });

  test('an offloaded hosted iOS build carries its handoff through artifact caching into delivery', async () => {
    reserve();
    configureMini();
    const handoff = {
      serverKey: 'KKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKA',
      token: 'a'.repeat(64),
      sha256: 'b'.repeat(64),
    };
    const artifactPath = join(root, 'fetched.app');
    mkdirSync(artifactPath);
    vi.spyOn(offloadClient, 'chooseBuildMachine').mockResolvedValue({
      machine: 'mini',
      offer: { capacity: {}, warm: { checkout: true, dependencies: false, build: true } },
      target: { platform: 'ios' },
      warmth: 'checkout',
    } as offloadClient.OffloadChoice);
    vi.spyOn(offloadClient, 'offloadBuild').mockResolvedValue({
      ok: true,
      machine: 'mini',
      artifactPath,
      serverKey: 'w'.repeat(43),
      handoff,
      compilationCache: { status: 'not-run', hits: null, cacheableTasks: null, hitRatePercent: null },
      ccache: { status: 'not-run', hits: null, misses: null, hitRatePercent: null },
      timings: {
        offerMs: 0,
        syncMs: 0,
        workerMs: 10,
        fetchMs: 0,
        totalMs: 10,
        worker: {},
        uploadedBytes: 0,
        artifactBytes: 0,
      },
    });
    const placement: HostedIosPlacement = {
      machine: 'mini',
      selected: 'mini',
      session: '23456789-1234-1234-1234-123456789abc',
      appAttempt: 'app',
      device: {
        udid: '12345678-1234-1234-1234-123456789abc',
        name: 'stim-hosted',
        deviceType: 'iPhone',
        deviceTypeId: 'iphone',
        runtime: 'iOS 27.0',
        runtimeId: 'ios27',
        architecture: 'arm64',
      },
      agent: { driver: 'none', setting: 'hosting.agentDriver' },
    };
    let delivered = false;
    const result = await run(
      { remote: 'mini', remoteBuild: 'mini', json: true },
      {
        prepareHostedIos: async () => ({
          host: { machine: 'mini', connection: { close: () => {} } },
          choice: placement.device!,
          session: null,
        }),
        storeBuild: (_platform, _key, path) => path,
        buildIos: () => {
          throw new Error('unexpected local compile');
        },
        placeHostedIos: async (_target, args) => {
          expect(args.handoff).toEqual(handoff);
          args.reserved(placement);
          delivered = true;
          return { placement, launched: 'unverified' };
        },
      },
    );
    expect(result.exitCode).toBeNull();
    expect(offloadClient.chooseBuildMachine).toHaveBeenCalledWith(
      expect.objectContaining({ target: expect.objectContaining({ runtime: 'ios27' }) }),
    );
    expect(offloadClient.offloadBuild).toHaveBeenCalledWith(
      expect.objectContaining({ request: expect.objectContaining({ runtime: 'ios27' }) }),
    );
    expect(delivered).toBe(true);
    expect(parseFirst(result.logs).offloadedTo).toBe('mini');
    expect(parseFirst(result.logs).offloadReason).toContain('this checkout last built ios there');
    expect(readLastBuilds(readWorkspaceState(root)).ios?.offloadReason).toContain('this checkout last built ios there');
  });

  test('SIGINT requested by stop records cancellation of a strict offload without any local compiler', async () => {
    reserve();
    configureMini();
    const choice = {
      machine: 'mini',
      offer: { capacity: {}, warm: { checkout: false, dependencies: false, build: false } },
    } as offloadClient.OffloadChoice;
    vi.spyOn(offloadClient, 'chooseBuildMachine').mockResolvedValue(choice);
    vi.spyOn(offloadClient, 'offloadBuild').mockImplementation(async ({ onEnter }) => {
      onEnter('compile');
      const [claim] = readClaimSet(join(workspaceDir(root), 'native-run.lock')).live;
      assert(claim);
      requestNativeRunCancel(root, claim.claimId);
      process.emit('SIGINT');
      return { ok: false, machine: 'mini', reason: 'the worker build was cancelled' };
    });
    const compile = vi.fn<() => never>();
    const slot = vi.fn<() => never>();
    const result = await run({ remoteBuild: 'mini', json: true }, { buildIos: compile, acquireBuildSlot: slot });
    expect(parseFirst(result.logs).code).toBe('STIM_CANCELLED');
    expect(readLastBuilds(readWorkspaceState(root)).ios).toMatchObject({
      status: 'failed',
      errorCode: 'STIM_CANCELLED',
      buildMachine: 'mini',
      builtOn: 'mini',
    });
    expect(compile).not.toHaveBeenCalled();
    expect(slot).not.toHaveBeenCalled();
  });
});

test.each([
  { wait: undefined, expected: undefined },
  { wait: '30', expected: 30_000 },
  { wait: false, expected: 0 },
  { wait: '0', expected: 0 },
])('owned iOS slot wait accepts %j and preserves physical lease defaults', ({ wait, expected }) => {
  expect(resolveIosWait({ wait }, false)).toMatchObject({ deviceSlotWaitMs: expected });
  expect(resolveIosWait({ wait }, true)).toMatchObject({
    waitSeconds: wait === undefined || wait === false ? 60 : Number(wait),
    noWait: wait === false,
  });
});

test('stop cancels an iOS cache hit waiting on boot, releases its ticket, and never installs', async () => {
  reserve();
  setExecutor(makeExecutor());
  const boot = vi.fn<() => Promise<void>>(async () => {});
  try {
    const result = await run(
      { json: true },
      {
        resolveBuild: () => join(root, 'cached', 'Fixture.app'),
        ensureBooted: async ({ deviceSlotWait }) => {
          await withDeviceBootAdmission({ platform: 'ios', key: UDID }, boot, {
            ...deviceSlotWait,
            root,
            max: 1,
            sources: { config: null, sims: [makeIosSim({ udid: 'other', name: 'stim-other', state: 'Booted' })] },
            waitingFor: (info) => {
              deviceSlotWait!.waitingFor!(info);
              if (!info) return;
              const [claim] = readClaimSet(join(workspaceDir(root), 'native-run.lock')).live;
              assert(claim);
              requestNativeRunCancel(root, claim.claimId);
              process.emit('SIGINT');
            },
          });
          return { ok: true, udid: UDID };
        },
      },
    );
    expect(parseFirst(result.logs)).toMatchObject({ code: 'STIM_CANCELLED' });
    expect(result.exitCode).toBe(130);
    expect(boot).not.toHaveBeenCalled();
    expect(result.calls.order).not.toContain('installIosApp');
    expect(readClaimSet(join(tmpHome, 'device-waits')).live).toEqual([]);
  } finally {
    resetExecutor();
  }
});

describe('registered iOS project recipes', () => {
  function nativeProject() {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'tooling-only' }));
    mkdirSync(join(root, 'Native.xcodeproj'));
    writeFileSync(join(root, 'Native.xcodeproj', 'project.pbxproj'), 'native project');
    writeFileSync(join(root, 'Native.swift'), 'struct NativeApp {}');
    upsertProject(root, {});
    setDevice(root, 'ios', { deviceUdid: UDID, deviceName: 'stim-fixture', owned: true });
    return createProjectRegistry([
      ...projectIntegrations.filter((provider) => provider.id !== 'native-xcode'),
      nativeIosFixture,
    ]);
  }

  function compiler(onCompile: () => void = () => {}, products = join(root, 'products')) {
    const requests: { file: string; args: readonly string[]; cwd: unknown }[] = [];
    const app = join(products, 'Native.app');
    setExecutor(
      makeExecutor({
        runFile(file, args = []) {
          if (file === 'cp') {
            cpSync(args.at(-2)!, args.at(-1)!, { recursive: true });
            return '';
          }
          if (file === 'plutil') return readFileSync(args.at(-1)!, 'utf8');
          if (file === 'xcodebuild' && args.includes('-version')) return 'Xcode 26.0\nBuild version 17A400\nSDK 26.0';
          if (file === 'xcrun' && args.includes('--version'))
            return args.includes('swift') ? 'Apple Swift version 6.4' : 'Apple clang version 17.0';
          if (file === 'xcode-select') return '/Applications/Xcode.app/Contents/Developer';
          if (file === 'xcodebuild' && args.includes('-list'))
            return JSON.stringify({ project: { name: 'Native', schemes: ['Native'] } });
          if (file === 'xcodebuild' && args.includes('-showBuildSettings'))
            return JSON.stringify([
              {
                buildSettings: {
                  PRODUCT_TYPE: 'com.apple.product-type.application',
                  PLATFORM_NAME: 'iphonesimulator',
                  TARGET_BUILD_DIR: products,
                  TARGET_NAME: 'Native',
                  PROJECT_FILE_PATH: join(root, 'Native.xcodeproj'),
                  FULL_PRODUCT_NAME: 'Native.app',
                },
              },
            ]);
          return '';
        },
        spawn(file, args = [], options = {}) {
          requests.push({ file, args, cwd: options.cwd });
          const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter };
          child.stdout = Object.assign(new EventEmitter(), { setEncoding: () => {} });
          child.stderr = Object.assign(new EventEmitter(), { setEncoding: () => {} });
          setImmediate(() => {
            mkdirSync(app, { recursive: true });
            writeFileSync(
              join(app, 'Info.plist'),
              JSON.stringify({ CFBundleIdentifier: 'org.example.native', CFBundleExecutable: 'Native' }),
            );
            writeFileSync(join(app, 'Native'), 'native app', { mode: 0o755 });
            onCompile();
            child.stdout.emit('data', 'BUILD SUCCEEDED\n');
            child.emit('close', 0, null);
          });
          return child as unknown as ChildProcess;
        },
      }),
    );
    return requests;
  }

  test.each(['Debug', 'Release'])(
    'a native %s recipe reuses its app with release bundle swaps disabled',
    async (configuration) => {
      const projectRegistry = nativeProject();
      const requests = compiler();
      const deps = {
        projectRegistry,
        readBundleId,
        readBundleExecutable,
        resolveSettings: () => ({ optimizations: { releaseBundleSwap: false } }),
      };
      const first = await run({ configuration, json: true }, deps);
      expect(first.exitCode).toBe(null);
      const facts = parseFirst(first.logs);
      expect(facts).toMatchObject({
        configuration,
        metroPort: null,
        bundleId: 'org.example.native',
        launched: true,
        cacheHit: false,
      });
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({ file: 'xcodebuild', cwd: root });
      expect(requests[0]!.args).toEqual(
        expect.arrayContaining([
          '-project',
          join(root, 'Native.xcodeproj'),
          '-scheme',
          'Native',
          '-configuration',
          configuration,
          '-destination',
          `id=${UDID}`,
        ]),
      );
      expect(requests[0]!.args).not.toContain('-sdk');
      expect(first.calls.args.installIosApp).toMatchObject({ udid: UDID });
      expect(first.calls.args.launchIosApp).toMatchObject({ bundleId: 'org.example.native', metroPort: null });
      expect(first.calls.order).toContain('verifyReleaseLaunch');
      for (const forbidden of [
        'resolveProjectMetro',
        'startDevServer',
        'fingerprint',
        'runPrebuild',
        'runPodInstall',
        'buildIos',
        'swapJsBundle',
        'loadProjectProvider',
        'verifyLaunch',
      ])
        expect(first.calls.order).not.toContain(forbidden);
      expect(readWorkspaceLaunches(root).ios).toMatchObject({
        appId: 'org.example.native',
        metroPort: null,
        release: configuration === 'Release',
        runtime: 'process',
      });
      const second = await run({ configuration, json: true }, deps);
      expect(second.exitCode).toBe(null);
      const cached = parseFirst(second.logs);
      expect(cached).toMatchObject({
        configuration,
        metroPort: null,
        cacheHit: 'local',
        cacheSkipped: false,
        launched: true,
      });
      expect(requests).toHaveLength(1);
      expect(readFileSync(join(cached.appPath, 'Native'), 'utf8')).toBe('native app');
      const reload = await runReload({
        root,
        platform: 'ios',
        deps: {
          findWorkspace: () => root,
          getProject: () => getProject(root),
          readBrowser: () => null,
          resolveIos: () => ({ sim: makeIosSim({ udid: UDID, state: 'Booted' }) }),
          iosProcess: async () => ({ state: 'running', pid: 4242 }),
          resolveMetro: async () => {
            throw new Error('native reload must not probe Metro');
          },
          reloadMetro: async () => {
            throw new Error('native reload must not send a Metro command');
          },
        },
      });
      expect(reload).toMatchObject({ ok: false, error: { code: 'STIM_NO_METRO' } });
      expect(buildRecords().some((record) => String(record.msg).includes('native process'))).toBe(true);
      expect(buildRecords().some((record) => String(record.msg).includes('embedded JS'))).toBe(false);
    },
  );

  test('a recipe without the hosted target keeps an automatic placement here and refuses remote-only', async () => {
    const projectRegistry = nativeProject();
    compiler();
    writeConfigSetting({ scope: 'machine' }, 'remote.machines', ['mini']);
    writeConfigSetting({ scope: 'machine' }, 'ios.remote', 'auto');
    const automatic = vi.fn<typeof automaticDevicePlacement>();
    const deps = { projectRegistry, readBundleId, readBundleExecutable, automaticDevicePlacement: automatic };
    const local = await run({ json: true }, deps);
    expect(local.exitCode).toBe(null);
    expect(parseFirst(local.logs)).toMatchObject({ bundleId: 'org.example.native', launched: true });
    expect(local.calls.args.installIosApp).toMatchObject({ udid: UDID });
    const logs = readdirSync(workspaceLogsDir(root))
      .filter((name) => name.startsWith('build-ios.ndjson'))
      .map((name) => readFileSync(join(workspaceLogsDir(root), name), 'utf8'))
      .join('');
    expect(logs).toContain('"code":"hosted-unsupported"');
    const refused = await run({ remote: 'remote-only', json: true }, deps);
    expect(refused.exitCode).toBe(1);
    expect(refused.errs.join('\n')).toMatch(/cannot run on a hosted iOS simulator/);
    writeHostedIos(root, 'default', {
      machine: 'mini',
      selected: 'auto',
      session: '23456789-1234-1234-1234-123456789abc',
      appAttempt: 'attempt',
      device: null,
      agent: { driver: 'none', setting: 'hosting.agentDriver' },
    });
    const recorded = await run({ json: true }, deps);
    expect(parseFirst(recorded.logs)).toMatchObject({
      code: 'STIM_BAD_ARG',
      message: expect.stringContaining('runs on mini; run stim stop first'),
    });
    expect(recorded.calls.order).not.toContain('installIosApp');
    expect(automatic).not.toHaveBeenCalled();
  });

  test('a cache-ineligible native recipe compiles every run and releases its slot and install copy', async () => {
    nativeProject();
    const cache = vi.fn<() => never>(() => {
      throw new Error('cache access without an identity');
    });
    const loadProvider = vi.fn<() => never>(() => {
      throw new Error('provider access without an identity');
    });
    const temporary = join(tmpHome, 'native-install-copy');
    const projectRegistry = createProjectRegistry([
      ...projectIntegrations.filter((provider) => provider.id !== 'native-xcode'),
      {
        ...nativeIosFixture,
        inspect(path) {
          const match = nativeIosFixture.inspect(path);
          return match
            ? {
                ...match,
                ios: async (settings) => {
                  const project = await match.ios!(settings);
                  return {
                    ...project,
                    artifact(context) {
                      return {
                        ...project.artifact(context),
                        identity: async () => ({
                          cacheIneligible: 'native inputs include an undeclared external file',
                          incremental: attempt > 1,
                        }),
                        reconcile: async () => ({ identity: null, rekeyedBy: [], mutationLabel: '' }),
                        cache,
                        expoCache: { load: loadProvider, runOptions: null },
                        materialize: async (appPath, options) => {
                          expect(options.fresh).toBe(true);
                          cpSync(appPath, temporary, { recursive: true });
                          options.ownTemporary(temporary);
                          return temporary;
                        },
                      };
                    },
                  };
                },
              }
            : null;
        },
      },
    ]);
    let slotHeld = false;
    const requests = compiler(() => expect(slotHeld).toBe(true));
    const acquireBuildSlot = vi.fn<NonNullable<IosDeps['acquireBuildSlot']>>(async () => {
      expect(slotHeld).toBe(false);
      slotHeld = true;
      return { acquired: true, path: '/slot', index: 0 };
    });
    const releaseBuildSlot = vi.fn<() => boolean>(() => {
      expect(slotHeld).toBe(true);
      slotHeld = false;
      return true;
    });
    let attempt = 1;
    const recorded: StatsRun[] = [];
    for (; attempt <= 2; attempt++) {
      const result = await run(
        { json: true },
        {
          recordStats: (statsRun) => {
            recorded.push(statsRun);
            return { recorded: true, note: null };
          },
          projectRegistry,
          readBundleId,
          readBundleExecutable,
          getConcurrencyLimits: () => ({ maxBuilds: 1, maxDevices: 0 }),
          acquireBuildSlot,
          releaseBuildSlot,
          resolveCacheProviderConfig: () => ({ provider: 'fixture', options: {} }),
          loadCacheProvider: loadProvider,
        },
      );
      expect(result.exitCode).toBe(null);
      expect(parseFirst(result.logs)).toMatchObject({
        fingerprint: null,
        cacheKey: null,
        cacheHit: false,
        cacheSkipped: true,
        waitedForBuild: null,
        launched: true,
      });
      expect(requests).toHaveLength(attempt);
      expect(acquireBuildSlot).toHaveBeenCalledTimes(attempt);
      expect(releaseBuildSlot).toHaveBeenCalledTimes(attempt);
      expect(slotHeld).toBe(false);
      expect(result.calls.args.installIosApp).toMatchObject({ appPath: temporary });
      expect(existsSync(temporary)).toBe(false);
      expect(readClaimSet(join(workspaceDir(root), 'native-run.lock')).live).toEqual([]);
      for (const operation of ['acquireBuildLock', 'waitForBuild', 'releaseBuildLock'])
        expect(result.calls.order).not.toContain(operation);
    }
    expect(cache).not.toHaveBeenCalled();
    expect(loadProvider).not.toHaveBeenCalled();
    expect(recorded.map(({ uncached, incremental }) => ({ uncached, incremental }))).toEqual([
      { uncached: true, incremental: false },
      { uncached: true, incremental: true },
    ]);
  });

  test.each(['Debug', 'Release', 'Staging'])(
    'the production native Xcode provider builds and caches %s without Metro or JS mutation',
    async (configuration) => {
      nativeProject();
      writeNativeXcodeProject(root);
      const requests = compiler(() => {}, join(tmpHome, 'native-products'));
      const deps = {
        projectRegistry: createProjectRegistry(projectIntegrations),
        readBundleId,
        readBundleExecutable,
        resolveSettings: () => ({ optimizations: { releaseBundleSwap: false } }),
      };
      const first = await run({ configuration, json: true }, deps);
      expect(first.exitCode).toBe(null);
      expect(parseFirst(first.logs)).toMatchObject({ configuration, cacheHit: false, launched: true, metroPort: null });
      expect(requests).toHaveLength(1);
      expect(requests[0]!.args).toEqual(expect.arrayContaining(['-scheme', 'Native', '-configuration', configuration]));
      for (const forbidden of [
        'startDevServer',
        'fingerprint',
        'runPrebuild',
        'buildIos',
        'swapJsBundle',
        'verifyLaunch',
      ])
        expect(first.calls.order).not.toContain(forbidden);
      const second = await run({ configuration, json: true }, deps);
      expect(parseFirst(second.logs)).toMatchObject({
        configuration,
        cacheHit: 'local',
        launched: true,
        metroPort: null,
      });
      expect(requests).toHaveLength(1);
      writeFileSync(join(root, 'Native.swift'), 'struct EditedNativeApp {}');
      const edited = await run({ configuration, json: true }, deps);
      expect(parseFirst(edited.logs)).toMatchObject({ configuration, cacheHit: false, launched: true });
      expect(requests).toHaveLength(2);
    },
  );

  test.each(['Debug', 'Release'])(
    'native %s automatic placement preserves local capacity refusal without inspecting unsupported EAS',
    async (configuration) => {
      nativeProject();
      writeNativeXcodeProject(root);
      const requests = compiler();
      const checkEasFallback = vi.fn<() => Promise<{ usable: true }>>(async () => ({ usable: true }));
      const result = await run(
        { remote: 'auto', configuration, wait: false, json: true },
        {
          projectRegistry: createProjectRegistry(projectIntegrations),
          resolveSettings: () => ({ remote: { easFallback: true } }),
          getConcurrencyLimits: () => ({ maxBuilds: 0, maxDevices: 3 }),
          checkDeviceCapacity: () => ({ code: 'STIM_AT_CAPACITY', message: 'at capacity' }),
          checkEasFallback,
          automaticDevicePlacement: (args) =>
            automaticDevicePlacement(args, {
              machines: () => [],
              peek: () => ({ count: 3, max: 3, queued: 0, localLive: false }),
              capacity: () => ({ cpus: 4, loadPerCore: 1, maxLoadPerCore: 2, builds: 0, maxBuilds: 3 }),
              memory: () => 'normal',
              budget: async () => null,
            }),
        },
      );
      expect(result.exitCode).toBe(1);
      expect(parseFirst(result.logs)).toMatchObject({ code: 'STIM_AT_CAPACITY' });
      expect(checkEasFallback).not.toHaveBeenCalled();
      expect(requests).toEqual([]);
      expect(result.calls.order).not.toContain('ensureOwnedDevice');
      expect(result.calls.order).not.toContain('installIosApp');
      expect(readWorkspaceState(root)?.ios).toMatchObject({ devicePlacement: { decision: 'local' } });
    },
  );

  test.each(['Debug', 'Release', 'Staging'])(
    'the native Xcode provider delivers cached %s artifacts in hosted process mode without Metro',
    async (configuration) => {
      nativeProject();
      writeNativeXcodeProject(root);
      const requests = compiler(() => {}, join(tmpHome, 'native-products'));
      const hostDevice = {
        udid: 'host-owned',
        name: 'stim-hosted',
        deviceType: 'iPhone',
        deviceTypeId: 'iphone',
        runtime: '27.0',
        runtimeId: 'ios27',
        architecture: 'x86_64' as const,
      };
      const placement: HostedIosPlacement = {
        machine: 'mini',
        selected: 'mini',
        session: '12345678-1234-1234-1234-123456789abc',
        appAttempt: 'native',
        device: hostDevice,
        agent: { driver: 'none', setting: 'hosting.agentDriver' },
      };
      const delivered: unknown[] = [];
      const deps: LooseDeps = {
        projectRegistry: createProjectRegistry(projectIntegrations),
        readBundleId,
        readBundleExecutable,
        listAllIosSims: () => [{ udid: UDID, state: 'Shutdown', name: 'stim-fixture' }],
        resolveSettings: () => ({ optimizations: { releaseBundleSwap: false } }),
        prepareHostedIos: async () => {
          return { host: { machine: 'mini', connection: { close() {} } }, choice: hostDevice, session: null };
        },
        placeHostedIos: async (_target, options) => {
          delivered.push({ mode: options.mode, release: options.release, devClientScheme: options.devClientScheme });
          options.reserved(placement);
          return { placement, launched: true };
        },
      };
      for (const cacheHit of [false, 'local']) {
        const result = await run({ remote: 'mini', configuration, metroCheck: false, json: true }, deps);
        expect(result.exitCode).toBe(null);
        expect(parseFirst(result.logs)).toMatchObject({
          configuration,
          cacheHit,
          launched: true,
          metroPort: null,
          host: { machine: 'mini' },
        });
        for (const forbidden of [
          'startDevServer',
          'fingerprint',
          'runPrebuild',
          'buildIos',
          'swapJsBundle',
          'verifyLaunch',
          'ensureOwnedDevice',
          'ensureBooted',
          'installIosApp',
          'launchIosApp',
        ])
          expect(result.calls.order).not.toContain(forbidden);
      }
      expect(requests).toHaveLength(1);
      expect(requests[0]!.args).toEqual(
        expect.arrayContaining(['-configuration', configuration, '-destination', 'generic/platform=iOS Simulator']),
      );
      expect(readWorkspaceLaunches(root).ios).toMatchObject({
        runtime: 'process',
        metroPort: null,
        deviceId: placement.session,
      });
      expect(delivered).toHaveLength(2);
      for (const delivery of delivered)
        expect(delivery).toEqual({ mode: 'process', release: configuration !== 'Debug', devClientScheme: undefined });
    },
  );

  function processRuntimeRegistry(launchArguments: string[]) {
    return createProjectRegistry([
      ...projectIntegrations.filter((provider) => provider.id !== 'native-xcode'),
      {
        ...nativeIosFixture,
        inspect(path) {
          const match = nativeIosFixture.inspect(path);
          const ios = match?.ios;
          return match && ios
            ? {
                ...match,
                ios: async (settings) => ({
                  ...(await ios(settings)),
                  runtime: () =>
                    iosProcessRuntime(
                      async () => ({ ok: true, prepared: { metroPort: null } }),
                      'process',
                      launchArguments,
                    ),
                }),
              }
            : null;
        },
      },
    ]);
  }

  test('a process runtime passes its launch arguments to simctl launch and the launch record keeps them', async () => {
    nativeProject();
    compiler();
    const launchArguments = ['-DevServerURL', 'http://localhost:8081'];
    const result = await run(
      { configuration: 'Debug', json: true },
      { projectRegistry: processRuntimeRegistry(launchArguments), readBundleId, readBundleExecutable },
    );
    expect(result.exitCode).toBe(null);
    expect(result.calls.args.launchIosApp).toMatchObject({ bundleId: 'org.example.native', launchArguments });
    expect(readWorkspaceLaunches(root).ios).toMatchObject({ runtime: 'process', launchArguments });
  });

  test('a failed launch with launch arguments prints a console retry that passes them', async () => {
    nativeProject();
    compiler();
    const result = await run(
      { configuration: 'Debug', json: true },
      {
        projectRegistry: processRuntimeRegistry(['-DevServerURL', "it's here"]),
        readBundleId,
        readBundleExecutable,
        launchIosApp: () => ({ failed: true, reason: 'simctl launch failed' }),
      },
    );
    expect(result.exitCode).toBe(1);
    expect(parseFirst(result.logs).remedy).toContain(
      `--console ${UDID} org.example.native -DevServerURL 'it'\\''s here'\``,
    );
  });

  test('a recipe refusing fresh materialization cleans its owned copy and never installs', async () => {
    nativeProject();
    compiler();
    const temporary = join(tmpHome, 'refused-install-copy');
    const projectRegistry = createProjectRegistry([
      ...projectIntegrations.filter((provider) => provider.id !== 'native-xcode'),
      {
        ...nativeIosFixture,
        inspect(path) {
          const match = nativeIosFixture.inspect(path);
          return match
            ? {
                ...match,
                ios: async (settings) => {
                  const project = await match.ios!(settings);
                  return {
                    ...project,
                    artifact(context) {
                      const recipe = project.artifact(context);
                      return {
                        ...recipe,
                        materialize: async (appPath, options) => {
                          if (!options.fresh) return recipe.materialize(appPath, options);
                          mkdirSync(temporary);
                          options.ownTemporary(temporary);
                          return null;
                        },
                      };
                    },
                  };
                },
              }
            : null;
        },
      },
    ]);
    const result = await run({ configuration: 'Debug', json: true }, { projectRegistry });
    expect(result.exitCode).toBe(1);
    expect(parseFirst(result.logs)).toMatchObject({ code: 'STIM_INSTALL_FAILED' });
    expect(result.calls.order).not.toContain('installIosApp');
    expect(result.calls.order).not.toContain('launchIosApp');
    expect(existsSync(temporary)).toBe(false);
  });

  test('a native source edit during compilation prevents publication and the next run recompiles', async () => {
    const projectRegistry = nativeProject();
    let edited = false;
    const requests = compiler(() => {
      if (!edited) writeFileSync(join(root, 'Native.swift'), 'struct ChangedApp {}');
      edited = true;
    });
    const deps = { projectRegistry, readBundleId, readBundleExecutable };
    const first = await run({ configuration: 'Debug', json: true }, deps);
    expect(first.exitCode).toBe(null);
    expect(parseFirst(first.logs)).toMatchObject({ fingerprint: null, cacheKey: null, launched: true });
    const initialKey = first.calls.args.acquireBuildLock.key;
    assert(typeof initialKey === 'string');
    expect(resolveBuild('ios', initialKey)).toBeNull();
    const second = await run({ configuration: 'Debug', json: true }, deps);
    expect(second.exitCode).toBe(null);
    expect(requests).toHaveLength(2);
    expect(resolveBuild('ios', parseFirst(second.logs).cacheKey)).not.toBeNull();
    const third = await run({ configuration: 'Debug', json: true }, deps);
    expect(parseFirst(third.logs).cacheHit).toBe('local');
    expect(requests).toHaveLength(2);
  });

  test.each([{ device: true }, { easProfile: 'development' }])(
    'unsupported recipe capabilities refuse before resources: %j',
    async (options) => {
      const projectRegistry = nativeProject();
      const result = await run({ ...options, json: true }, { projectRegistry });
      expect(result.exitCode).toBe(1);
      expect(parseFirst(result.logs)).toMatchObject({
        code: 'STIM_BAD_ARG',
        message: expect.stringContaining('This project integration does not support'),
      });
      expect(result.calls.order).not.toContain('ensureOwnedDevice');
      expect(result.calls.order).not.toContain('fingerprint');
      expect(result.calls.order).not.toContain('resolveProjectMetro');
      expect(result.calls.order).not.toContain('buildIos');
    },
  );

  test('two admitted iOS recipes refuse before source or device work', async () => {
    const projectRegistry = nativeProject();
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { 'react-native': '0.81.0' } }));
    const result = await run({ json: true }, { projectRegistry });
    expect(result.exitCode).toBe(1);
    expect(parseFirst(result.logs)).toMatchObject({
      code: 'STIM_NO_PROJECT',
      message: expect.stringContaining('react-native, test-native-ios'),
    });
    expect(result.calls.order).toEqual([]);
  });
});

test.each(['local build', 'EAS hit'])(
  'cancellation during %s cache storage emits one iOS refusal and installs nothing',
  async (source) => {
    reserve();
    const result = await run(
      { json: true },
      {
        ...(source === 'EAS hit'
          ? {
              detectIsExpo: () => true,
              loadProjectProvider: async () => ({ provider: { easCli: '/fixture/eas' }, name: 'eas' }),
              resolveRemote: async () => ({ appPath: join(root, 'downloaded', 'Fixture.app') }),
            }
          : {}),
        storeBuild: async () => {
          const [claim] = readClaimSet(join(workspaceDir(root), 'native-run.lock')).live;
          assert(claim);
          requestNativeRunCancel(root, claim.claimId);
          process.emit('SIGINT');
          throw new Error('copy stopped');
        },
      },
    );
    expect(result.exitCode).toBe(130);
    expect(result.logs).toHaveLength(1);
    expect(parseFirst(result.logs)).toMatchObject({ code: 'STIM_CANCELLED' });
    expect(result.calls.order).not.toContain('installIosApp');
    expect(readClaimSet(join(workspaceDir(root), 'native-run.lock')).live).toEqual([]);
  },
);

test('Ctrl-C during the launch readiness wait ends the wait and records a cancelled run', async () => {
  reserve();
  const result = await run(
    { json: true },
    {
      verifyLaunch: ({ signal }: { signal?: AbortSignal } = {}) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          process.emit('SIGINT');
        }),
    },
  );
  expect(result.exitCode).toBe(130);
  expect(result.logs).toHaveLength(1);
  expect(parseFirst(result.logs)).toMatchObject({ code: 'STIM_CANCELLED' });
  expect(readLastBuilds(readWorkspaceState(root)).ios).toMatchObject({ status: 'failed', errorCode: 'STIM_CANCELLED' });
  expect(readBuildLedger()).toEqual([
    expect.objectContaining({
      platform: 'ios',
      outcome: 'cancelled',
      failure: expect.objectContaining({ code: 'STIM_CANCELLED' }),
    }),
  ]);
});

test('provider upload cancellation after launch emits one iOS refusal and records failure', async () => {
  reserve();
  let uploadAborted = false;
  let uploadClosed = false;
  let exitedBeforeUploadClosed = false;
  const result = await run(
    { json: true },
    {
      resolveCacheProviderConfig: () => ({ provider: './cache.cjs', options: {}, baseDir: root }),
      loadCacheProvider: async () => ({
        name: 'fixture-cache',
        provider: {
          builds: {
            resolve: () => null,
            store: ({ signal }: { signal: AbortSignal }) =>
              new Promise((_resolve, reject) => {
                signal.addEventListener(
                  'abort',
                  () => {
                    uploadAborted = true;
                    setImmediate(() => {
                      uploadClosed = true;
                      reject(signal.reason);
                    });
                  },
                  { once: true },
                );
              }),
          },
        },
      }),
      launchIosApp: async () => {
        process.emit('SIGINT');
        return { pid: DEVICE_PID };
      },
    },
    () => {
      exitedBeforeUploadClosed ||= !uploadClosed;
    },
  );
  expect(exitedBeforeUploadClosed).toBe(false);
  expect(uploadAborted).toBe(true);
  expect(result.exitCode).toBe(130);
  expect(result.logs).toHaveLength(1);
  expect(parseFirst(result.logs)).toMatchObject({ code: 'STIM_CANCELLED' });
  expect(readLastBuilds(readWorkspaceState(root)).ios).toMatchObject({ status: 'failed', errorCode: 'STIM_CANCELLED' });
});

test('a linux host with no Mac refuses a local simulator before any work, and the plan agrees', async () => {
  const result = await run({ json: true }, { hostPlatform: () => 'linux' });
  expect(result.exitCode).toBe(1);
  for (const step of ['startDevServer', 'runPrebuild', 'buildIos']) expect(result.calls.order).not.toContain(step);
  const refusal = { code: 'STIM_NO_DEVICE', remedy: expect.stringContaining('--remote-build <mac>') };
  expect(parseFirst(result.logs)).toMatchObject(refusal);

  const plan = await run({ plan: true, json: true }, { hostPlatform: () => 'linux' });
  expect(plan.exitCode ?? 0).toBe(0);
  expect(parseFirst(plan.logs)).toMatchObject({ platform: 'ios', outcome: null, refusal });
});

describe('remote.easBuildFallback', () => {
  const easApp = () => join(root, 'Eas.app');
  const fullSlots = vi.fn<NonNullable<IosDeps['acquireBuildSlot']>>(async (args) => {
    if (args.ceilingMs === 0) throw new BuildSlotCapacityError('all 1 build slots are taken', 'retry');
    return { acquired: true, unlimited: true, slotWaitMs: 1000 };
  });
  const runFull = (opts: Record<string, unknown>, overrides: LooseDeps = {}) =>
    run(
      { json: true, ...opts },
      {
        detectIsExpo: () => true,
        devClientScheme: () => 'exp+fixture',
        resolveSettings: () => ({ remote: { easBuildFallback: 'development-simulator' } }),
        getConcurrencyLimits: () => ({ maxBuilds: 1, maxDevices: 0 }),
        acquireBuildSlot: fullSlots,
        ...overrides,
      },
    );
  const easBuilt = (started: boolean) =>
    vi.spyOn(easBuild, 'buildOnEas').mockResolvedValue({
      ok: true,
      path: easApp(),
      fingerprint: 'eas-fingerprint',
      cacheKey: 'eas-key',
      buildId: 'eas-build-1',
      started,
    });

  beforeEach(() => {
    fullSlots.mockClear();
    reserve();
  });

  test('a full machine with no remote machine builds on EAS, says so once, installs it and records it', async () => {
    const buildOnEas = easBuilt(true);
    const { logs, calls, stderr } = await runFull({});
    expect(buildOnEas).toHaveBeenCalledWith(
      expect.objectContaining({ platform: 'ios', profile: 'development-simulator', root }),
    );
    expect(stderr).toContain(
      'no free build slot here (concurrency.maxBuilds 1); no remote machine is paired -> building on EAS Build with profile development-simulator (remote.easBuildFallback)',
    );
    expect(calls.order).not.toContain('buildIos');
    expect(calls.args.installIosApp.appPath).toBe(easApp());
    const payload = parseFirst(logs);
    expect(payload).toMatchObject({ cacheHit: false, builtOn: 'eas', offloadedTo: 'eas', launched: true });
    expect(payload.offloadReason).toContain('EAS build eas-build-1 of profile development-simulator');
    expect(readWorkspaceState(root)?.lastBuild).toMatchObject({ status: 'ok', offloadedTo: 'eas', builtOn: 'eas' });
  });

  test('an EAS build of the same fingerprint installs as a remote hit with no build recorded', async () => {
    easBuilt(false);
    const { logs } = await runFull({});
    const payload = parseFirst(logs);
    expect(payload).toMatchObject({ cacheHit: 'remote' });
    expect(payload.offloadedTo).toBeUndefined();
  });

  test('a free build slot builds here without asking EAS', async () => {
    const buildOnEas = easBuilt(true);
    const { calls } = await runFull({}, { acquireBuildSlot: async () => ({ acquired: true, unlimited: true }) });
    expect(buildOnEas).not.toHaveBeenCalled();
    expect(calls.order).toContain('buildIos');
  });

  test.each([{ remoteBuild: 'local' }, { configuration: 'Release' }, { scheme: 'Other' }])(
    'an explicit choice never falls back: %j',
    async (opts) => {
      const buildOnEas = easBuilt(true);
      await runFull(opts);
      expect(buildOnEas).not.toHaveBeenCalled();
      expect(fullSlots.mock.calls.every(([args]) => args.ceilingMs === undefined)).toBe(true);
    },
  );

  test('when EAS cannot build it, the run says why and waits for a slot here', async () => {
    vi.spyOn(easBuild, 'buildOnEas').mockResolvedValue({
      ok: false,
      code: 'STIM_EAS_UNAVAILABLE',
      message: 'eas-cli is not logged in',
      remedy: 'Run eas login.',
    });
    const { calls, stderr } = await runFull({});
    expect(stderr).toContain('EAS Build fallback stopped: eas-cli is not logged in -> waiting for a build slot here');
    expect(fullSlots).toHaveBeenLastCalledWith(expect.not.objectContaining({ ceilingMs: 0 }));
    expect(calls.order).toContain('buildIos');
  });
});

test('cache.fingerprintEnv strips disallowed project env vars from prebuild, pods, and xcodebuild', async () => {
  writeFileSync(join(root, '.stim.json'), JSON.stringify({ cache: { fingerprintEnv: [] } }));
  vi.stubEnv('APP_VARIANT', 'paid');
  try {
    let prebuildOpts: { env?: NodeJS.ProcessEnv } | undefined;
    let podOpts: { env?: NodeJS.ProcessEnv } | undefined;
    const { calls } = await run(
      { metroCheck: false },
      {
        planPrebuild: () => 'generate',
        runPrebuild: async (_root: string, _platform: string, _log: unknown, opts?: { env?: NodeJS.ProcessEnv }) => {
          prebuildOpts = opts;
          return { ok: true, durationMs: 100 };
        },
        readPodState: () => ({
          hasPodfile: true,
          lockText: 'a',
          manifestText: 'b',
          dir: join(root, 'ios'),
          podfileChecksum: null,
        }),
        podsAreStale: () => true,
        runPodInstall: async (_root: string, _log: unknown, opts?: { env?: NodeJS.ProcessEnv }) => {
          podOpts = opts;
          return { ok: true, durationMs: 100 };
        },
      },
    );
    expect(prebuildOpts?.env).toBeDefined();
    expect(prebuildOpts?.env?.APP_VARIANT).toBeUndefined();
    expect(podOpts?.env).toBeDefined();
    expect(podOpts?.env?.APP_VARIANT).toBeUndefined();
    expect(calls.args.buildIos.env).toBeDefined();
    expect(calls.args.buildIos.env?.APP_VARIANT).toBeUndefined();
  } finally {
    vi.unstubAllEnvs();
  }
});

test('cache.ignoreEnv strips ignored env vars from Release cache-hit JS swaps', async () => {
  writeFileSync(join(root, '.stim.json'), JSON.stringify({ cache: { ignoreEnv: ['EXPO_PUBLIC_*'] } }));
  vi.stubEnv('EXPO_PUBLIC_FLAG', 'secret');
  try {
    const cached = join(root, 'cached.app');
    const { calls } = await run(
      { configuration: 'Release', metroCheck: false },
      {
        resolveBuild: () => cached,
      },
    );
    expect(calls.order).toContain('swapJsBundle');
    expect(calls.args.swapJsBundle.env).toBeDefined();
    expect(calls.args.swapJsBundle.env?.EXPO_PUBLIC_FLAG).toBeUndefined();
  } finally {
    vi.unstubAllEnvs();
  }
});
