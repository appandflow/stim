import { FINGERPRINT_SCHEMA } from '../fingerprint/key.ts';
import * as easBuild from '../engine/eas-build.ts';
import type { Fingerprint } from '../fingerprint/evaluate.ts';
import * as desktopLinks from '../devices/stim-desktop.ts';
import { testContext } from './_context.ts';
import { recordBuild, recordedBuildKey } from '../engine/recorded-build.ts';
import { createStim } from '../api.ts';
import * as androidOperation from '../commands/android.ts';
import { operationState } from '../engine/operation-state.ts';
import { nativeAndroidFixture } from './_native-android-project.ts';
import { WorkspaceProcessCleanupError } from '../engine/workspace-process-lock.ts';
import { readWorkspaceLaunches } from '../stimd/metro/state.ts';
import { reviveDeps } from '../commands/revive.ts';
import { runReload } from '../commands/reload.ts';
import { resolveBuild } from '../cache/build-cache.ts';
import { patches, type StaticTarget as FingerprintTarget } from '../fingerprint/inputs.ts';
import { projectIntegrations } from '../integrations/projects.ts';
import { createProjectRegistry } from '../integrations/project-registry.ts';
import {
  reactNativeAndroidProject,
  type ReactNativeAndroidDependencies,
} from '../integrations/react-native-android.ts';
import { automaticDevicePlacement } from '../device-host/auto-placement.ts';
import { androidProcessRuntime } from '../commands/android/launch.ts';
import type { HostedNativeTarget } from '../device-host/hosted-native.ts';
import { workspaceId } from '@stim-cli/core';
import * as offloadClient from '../offload/client.ts';
import * as iosDevices from '../devices/ios.ts';
import { SETTING_SHAPE_REMEDY } from '../workspace/settings.ts';
import * as installedArtifact from '../engine/installed-artifact.ts';
import { hashFile } from '../engine/installed-artifact.ts';
import { onTestFinished, vi } from 'vitest';
import * as crashDiagnostics from '../diagnostics/native-crash.ts';
import { getExecutor, resetExecutor, setExecutor } from '../exec.ts';
import { recordCreatedDevice } from '../devices/created-devices.ts';
import assert from 'node:assert';
import { captureProcessToken } from '../process-identity.ts';
import { ClaimRefusedError, ClaimUnavailableError, claimRemoveCommand, readClaimSet } from '../ownership-claim.ts';
import { AvdBootError, AvdRecoveryError } from '../engine/device-android.ts';
import { ensureRemoteBootOwned } from '../engine/device-remote.ts';
import { DeviceAdmissionRefusal, withDeviceBootAdmission } from '../engine/device-capacity.ts';
import { requestNativeRunCancel, withNativeBuildRun } from '../engine/native-run.ts';
import { BuildSlotCapacityError, type acquireBuildSlot } from '../engine/build-slots.ts';
import {
  ACTIVE_BUILD_KEY,
  NO_BUILD_PROGRESS,
  buildReport,
  parseActiveBuild,
  startBuildProgress,
} from '../engine/build-progress.ts';
import { ensureOwnedDevice } from '../engine/device.ts';
import { EventEmitter, once } from 'node:events';
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runCli } from '../cli/define-op.ts';
import {
  getProject,
  loadConfig,
  saveConfig,
  setDevice,
  upsertProject,
  writeConfigSetting,
} from '../workspace/config.ts';
import {
  buildMachinesFile,
  openLogDir,
  queryLogs,
  readBuildHistory,
  readBuildLedger,
  readLastBuilds,
  readStats,
} from '@stim-cli/core/state';
import { parseNdjsonText } from '../ndjson.ts';
import {
  workspaceDir,
  workspaceAgentDeviceDir,
  emulatorLogFile,
  workspaceLogsDir,
  workspaceStateFile,
} from '../workspace/paths.ts';
import { readWorkspaceState, writeWorkspaceState } from '../workspace/workspace-state.ts';
import androidCommand, {
  NO_DEVICE,
  androidDevClientScheme,
  androidSystemImageSetting,
  androidVariantSetting,
  isReleaseVariant,
  resolveSystemImage,
  resolveVariant,
  apkPackage,
  apkDevClientFacts,
  dumpApkManifest,
  findAapt,
  parseXmltree,
  killPreviousCollector,
  lastBuildRecord,
  noDeviceDiagnostic,
  startCollector,
  phaseLine,
  runAndroid,
} from '../commands/android.ts';
import * as androidDevices from '../devices/android.ts';
import { hostSystemImageArch, newestBuildTools } from '../devices/android.ts';
import { BUILD_ERROR, type BuildAndroidResult } from '../engine/gradle.ts';
import {
  ADB_INSTALL_TIMEOUT_MS,
  installAndroidApp,
  deviceShellArg,
  androidDevClientUrl,
} from '../engine/app-install.ts';
import { LAUNCH_UNVERIFIED, verifyLaunch } from '../engine/launch-verify.ts';
import type { AssetManifest } from '../engine/asset-manifest.ts';
import { PREBUILD_ERROR, recordPrebuild } from '../engine/prebuild.ts';
import type { recordCapacityRefusal as recordRefusal, RecordStatsResult, StatsRun } from '../engine/stats.ts';
import { collectorProcessTitle, asProcessExit, makeError, makeExecutor, writeCasToolchain } from './_factories.ts';
import { listLeaseFiles, takeLease } from '../engine/device-lease.ts';
import { writeSignedApk } from './_signed-apk.ts';

const IMAGES = [
  { api: 36, tag: 'google_apis', arch: 'arm64-v8a', pkg: 'system-images;android-36;google_apis;arm64-v8a' },
  { api: 35, tag: 'google_apis', arch: 'arm64-v8a', pkg: 'system-images;android-35;google_apis;arm64-v8a' },
];
import { DEBUG_VERIFY_STEP_MS, type RunLease } from '../engine/device-lease-run.ts';

vi.mock('../devices/stim-desktop.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../devices/stim-desktop.ts')>()),
  workspaceLinks: () => undefined,
}));

vi.mock('../apksim/runtime.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../apksim/runtime.ts')>()),
  apkSimPreflight: () => null,
  launchApkSim: async () => {},
}));

const FINGERPRINT = 'a3f9b1c2d3e4f5a6b7c8d9e0f1a2b3c4'.padEnd(64, '0');
const androidFingerprint = (hash: string, fields: Partial<Fingerprint> = {}): Fingerprint => ({
  schema: FINGERPRINT_SCHEMA,
  hash,
  platform: 'android',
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
const CACHE_KEY = `${FINGERPRINT}-debug-sim`;
const STORED_ASSETS: AssetManifest = {
  version: 1,
  assets: [{ path: 'drawable-mdpi/logo.png', sha256: 'a'.repeat(64) }],
};
const CAPTURED_ASSETS: AssetManifest = {
  version: 1,
  assets: [{ path: 'drawable-mdpi/logo.png', sha256: 'e'.repeat(64) }],
};

const PREVIOUS_COLLECTOR_PID = process.pid + 1;

let home: string;
let root: string;
let androidHome: string | undefined;
let androidSdkRoot: string | undefined;

beforeEach(() => {
  const real = getExecutor();
  setExecutor({
    ...real,
    runFileQuietAsync: (file, args, opts) =>
      file === 'adb' ? Promise.resolve(null) : real.runFileQuietAsync(file, args, opts),
  });
  onTestFinished(() => resetExecutor());
  home = mkdtempSync(join(tmpdir(), 'stim-home-'));
  process.env.STIM_HOME = home;
  for (const name of ['stim-adopted', 'stim-app-412', 'stim-replacement']) recordCreatedDevice('android', name);
  androidHome = process.env.ANDROID_HOME;
  androidSdkRoot = process.env.ANDROID_SDK_ROOT;
  process.env.ANDROID_HOME = join(home, 'sdk');
  mkdirSync(process.env.ANDROID_HOME);
  delete process.env.ANDROID_SDK_ROOT;
  root = realpathSync(mkdtempSync(join(tmpdir(), 'stim-android-')));
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({
      name: 'app',
      dependencies: { 'react-native': '0.81.0' },
      scripts: { android: 'react-native run-android' },
    }),
  );
  mkdirSync(join(root, 'android', 'app'), { recursive: true });
  writeFileSync(join(root, 'android', 'app', 'build.gradle'), 'android {\n  namespace "com.example.app"\n}\n');
  upsertProject(root, { metroPort: 8082 });
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
  delete process.env.STIM_HOME;
  if (androidHome === undefined) delete process.env.ANDROID_HOME;
  else process.env.ANDROID_HOME = androidHome;
  if (androidSdkRoot === undefined) delete process.env.ANDROID_SDK_ROOT;
  else process.env.ANDROID_SDK_ROOT = androidSdkRoot;
});

async function parseRemoteOption(args: string[]): Promise<unknown> {
  let parsed: Record<string, unknown> = {};
  await runCli({ ...androidCommand, run: ({ options }) => void (parsed = options) }, args, { version: '0.0.0' });
  return parsed.remote;
}

describe('--remote', () => {
  test('the CLI parser accepts backend and hosting names but rejects malformed targets', async () => {
    expect(await parseRemoteOption(['--remote', 'proxy'])).toBe('proxy');
    expect(await parseRemoteOption(['--remote', 'eas'])).toBe('eas');
    await expect(parseRemoteOption(['--remote'])).rejects.toThrow(/argument missing/i);
    expect(await parseRemoteOption(['--remote', 'mini'])).toBe('mini');
    expect(await parseRemoteOption(['--remote', 'auto'])).toBe('auto');
    await expect(parseRemoteOption(['--remote', 'bad name'])).rejects.toThrow(/tailnet machine name/i);
  });
});

function fakeApk(name = 'app-debug.apk') {
  const dir = join(root, 'android', 'app', 'build', 'outputs', 'apk', 'debug');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, 'apk');
  return path;
}

const never = (what: string) => () => {
  throw new Error(`${what} must not run in this case`);
};

interface AcquireLockArgs {
  platform?: string;
  key?: string;
  root?: string | null;
  logFile?: string | null;
}
interface BuildArgs {
  root?: string;
  logWriter?: unknown;
  variant?: string | null;
  abi?: string | null;
}
interface InstallArgs {
  apkPath?: string | null;
  packageName?: string | null;
  allowUninstall?: boolean;
  serial?: string;
}
interface SwapArgs {
  root?: string;
  isExpo?: boolean;
  cachedApkPath?: string;
  env?: NodeJS.ProcessEnv;
  keystore?: { path?: string; pass?: string };
  storedAssets?: AssetManifest | null;
}
interface LaunchArgs {
  metroPort?: string | number;
  devClientScheme?: string | null;
  packageName?: string;
  serial?: string;
  physical?: boolean;
}
interface RemoteBuildArgs {
  platform?: string | null;
  fingerprintHash?: string | null;
  projectRoot?: string | null;
  runOptions?: Record<string, unknown> | null;
}
interface UploadArgs {
  buildPath?: string | null;
  fingerprintHash?: string | null;
  runOptions?: Record<string, unknown> | null;
}
interface EasAuthArgs {
  owner?: string | null;
  projectRoot?: string | null;
}
interface VerifyArgs {
  logsDir?: string;
  since?: string | number;
  metroPort?: string | number | null;
  platform?: string | null;
  timeoutMs?: number;
  deviceStreamId?: string | null;
}

interface Calls {
  ensureDevice: unknown[];
  booted: unknown[];
  metro: unknown[][];
  fingerprint: unknown[];
  untracked: unknown[];
  resolveCached: unknown[][];
  storeCached: unknown[][];
  storedAssets: unknown[][];
  captureAssets: unknown[][];
  prebuild: unknown[][];
  build: BuildArgs[];
  install: InstallArgs[];
  launch: LaunchArgs[];
  launchRelease: LaunchArgs[];
  verifyRelease: unknown[];
  swapApk: SwapArgs[];
  scheme: unknown[][];
  logStarts: import('../stimd/logs/streams.ts').StreamSpec[];
  kill: unknown[][];
  loadProvider: unknown[][];
  resolveRemoteBuild: RemoteBuildArgs[];
  uploadRemoteBuild: UploadArgs[];
  easAuth: EasAuthArgs[];
  acquireLock: AcquireLockArgs[];
  releaseLock: unknown[];
  waitForBuild: unknown[];
  verify: VerifyArgs[];
  ensureStorage: unknown[];
  readApkPackage: unknown[];
  order: string[];
}

type AndroidBuildSuccess = Extract<BuildAndroidResult, { ok: true }>;
type AndroidBuildFailure = Extract<BuildAndroidResult, { ok: false }>;

function makeAndroidBuildSuccess(
  fields: Pick<AndroidBuildSuccess, 'apkPath'> & Partial<Omit<AndroidBuildSuccess, 'ok'>>,
): AndroidBuildSuccess {
  return { ok: true, apkNote: null, durationMs: 0, lastLines: [], ...fields };
}

function makeAndroidBuildFailure(
  fields: Pick<AndroidBuildFailure, 'code' | 'reason'> & Partial<Omit<AndroidBuildFailure, 'ok'>>,
): AndroidBuildFailure {
  return { ok: false, diagnostics: [], truncated: 0, durationMs: 0, lastLines: [], ...fields };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function harness(overrides: Record<string, unknown> & Pick<ReactNativeAndroidDependencies, 'build'> = {}) {
  const calls: Calls = {
    ensureDevice: [],
    booted: [],
    metro: [],
    fingerprint: [],
    untracked: [],
    resolveCached: [],
    storeCached: [],
    storedAssets: [],
    captureAssets: [],
    prebuild: [],
    build: [],
    install: [],
    launch: [],
    launchRelease: [],
    verifyRelease: [],
    swapApk: [],
    scheme: [],
    logStarts: [],
    kill: [],
    loadProvider: [],
    resolveRemoteBuild: [],
    uploadRemoteBuild: [],
    easAuth: [],
    acquireLock: [],
    releaseLock: [],
    waitForBuild: [],
    verify: [],
    ensureStorage: [],
    readApkPackage: [],
    order: [],
  };
  const stderr: string[] = [];
  const stdout: string[] = [];
  let currentFingerprint: NonNullable<ReactNativeAndroidDependencies['fingerprint']>;
  const options = {
    root,
    projectRegistry: undefined as NonNullable<Parameters<typeof runAndroid>[0]>['projectRegistry'],
    ensureRemoteBootOwned: (args: Parameters<typeof ensureRemoteBootOwned>[0]) =>
      ensureRemoteBootOwned({ ...args, ledgerRoot: join(home, 'machine-eas') }),
    deviceAbi: async () => null,
    ensureDevice: async (args: unknown = {}) => {
      calls.ensureDevice.push(args);
      return { avdName: 'stim-app-412', consolePort: 5584, owned: true };
    },
    listSystemImages: () => IMAGES,
    ensureImage: async () => ({ ok: true as const, installed: false }),
    ensureDeviceBooted: async (args: unknown = {}) => {
      calls.booted.push(args);
      return { ok: true, serial: 'emulator-5584' };
    },
    resolveAvdSerial: async () => ({ serial: 'emulator-5584' }),
    waitForDeviceBoot: never('an unchanged serial readiness wait'),
    dataFreeBytes: async () => null,
    trimCaches: never('a cache trim'),
    wipeDevice: never('an emulator wipe'),
    resolveMetro: async (port: number, path: string) => {
      calls.metro.push([port, path]);
      return { metro: { pid: 41233, leader: 41233, cwd: root } };
    },
    warmMetro: async () => {},
    fingerprint: async (path: string) => {
      calls.fingerprint.push(path);
      return androidFingerprint(FINGERPRINT);
    },
    fingerprintForBuild: async (
      ...args: Parameters<NonNullable<ReactNativeAndroidDependencies['fingerprintForBuild']>>
    ) => {
      const [projectRoot, target, { operation, embedMode }] = args;
      const result = await currentFingerprint(projectRoot, target, {
        env: operation?.env ?? process.env,
        embedMode,
        operation,
      });
      return 'uncertain' in result ? result : { fingerprint: result, check: null };
    },
    untracked: (args: { projectRoot: string }) => {
      calls.untracked.push(args);
      return [];
    },
    resolveCached: (platform: string, key: string) => {
      calls.order.push('resolveCached');
      calls.resolveCached.push([platform, key]);
      return null;
    },
    storedAssets: (platform: string, key: string) => {
      calls.order.push('storedAssets');
      calls.storedAssets.push([platform, key]);
      return STORED_ASSETS;
    },
    captureAssets: (projectRoot: string, opts: unknown = {}) => {
      calls.order.push('captureAssets');
      calls.captureAssets.push([projectRoot, opts]);
      return CAPTURED_ASSETS;
    },
    storeCached: (
      platform: string,
      key: string,
      path: string,
      opts: Parameters<NonNullable<ReactNativeAndroidDependencies['storeCached']>>[3] = {},
    ) => {
      calls.order.push('storeCached');
      const cacheOptions =
        typeof opts === 'string'
          ? opts
          : { overwrite: opts?.overwrite, inputs: opts?.inputs, assetManifest: opts?.assetManifest };
      calls.storeCached.push([platform, key, path, cacheOptions]);
      return path;
    },
    loadProvider: async (projectRoot: string, opts: Record<string, unknown> = {}) => {
      calls.loadProvider.push([projectRoot, opts]);
      return { none: true as const };
    },
    easAuth: async (args: EasAuthArgs = {}) => {
      calls.easAuth.push(args);
      return { ok: true as const, account: 'janic' };
    },
    resolveRemoteBuild: async (args: RemoteBuildArgs = {}) => {
      calls.order.push('resolveRemoteBuild');
      calls.resolveRemoteBuild.push(args);
      return null;
    },
    acquireLock: (args: AcquireLockArgs = {}) => {
      calls.order.push('acquireLock');
      calls.acquireLock.push(args);
      return {
        acquired: true as const,
        path: join(home, 'build-locks', 'android-k.lock'),
        lock: {
          pid: process.pid,
          projectRoot: root,
          startedAt: new Date().toISOString(),
          logFile: join(home, 'build-locks', 'android-k.log'),
        },
      };
    },
    releaseLock: (handle: unknown) => {
      calls.order.push('releaseLock');
      calls.releaseLock.push(handle);
      return true;
    },
    waitForBuild: async (args: unknown) => {
      calls.waitForBuild.push(args);
      throw new Error('nothing should be waited for unless the lock was held');
    },
    uploadRemoteBuild: async (args: UploadArgs = {}) => {
      calls.uploadRemoteBuild.push(args);
      return { uploaded: true as const };
    },
    prebuild: async (...args: unknown[]) => {
      calls.prebuild.push(args);
      return { ok: true, durationMs: 12000, nativeDir: join(root, 'android') };
    },
    build: async (args: BuildArgs = {}) => {
      calls.order.push('build');
      calls.build.push(args);
      return makeAndroidBuildSuccess({
        apkPath: fakeApk(),
        durationMs: 161000,
        lastLines: [],
        ccache: { status: 'reported' as const, hits: 176, misses: 204, hitRatePercent: 46.3 },
      });
    },
    ccacheFor: () => null,
    install: (args: InstallArgs = {}) => {
      calls.install.push(args);
      return { ok: true, apkPath: args.apkPath ?? '' };
    },
    launch: (args: LaunchArgs = {}) => {
      calls.launch.push(args);
      return {
        ok: true,
        mode: 'am-start',
        component: 'com.example.app/.MainActivity',
        devClientNote: null,
        reversed: ['tcp:8082->tcp:8082'],
        debugHttpHost: '10.0.2.2:8082',
        debugHttpHostNote: null,
      };
    },
    launchRelease: (args: LaunchArgs = {}) => {
      calls.order.push('launchRelease');
      calls.launchRelease.push(args);
      return { ok: true, mode: 'am-start', component: 'com.example.app/.MainActivity' };
    },
    verifyReleaseLaunched: async (args: unknown = {}) => {
      calls.order.push('verifyReleaseLaunched');
      calls.verifyRelease.push(args);
      return { verified: true, waitedMs: 3000, pid: 4242 };
    },
    swapApk: async (args: SwapArgs = {}) => {
      calls.order.push('swapApk');
      calls.swapApk.push(args);
      return {
        ok: true,
        apkPath: join(root, 'apk-swap', 'app-production-release.apk'),
        tmpDir: join(root, 'apk-swap'),
        hermes: true,
        durationMs: 4100,
      };
    },
    resolveDevClientScheme: async (projectRoot: string, apkPath: unknown) => {
      calls.scheme.push([projectRoot, apkPath]);
      return undefined;
    },
    readApkPackage: (apkPath: string | null) => {
      calls.readApkPackage.push(apkPath);
      return null;
    },
    startLogStream: async (spec: import('../stimd/logs/streams.ts').StreamSpec) => {
      calls.logStarts.push(spec);
      return { streamId: 'stream-1' };
    },
    kill: (pid: number, signal: NodeJS.Signals) => {
      calls.kill.push([pid, signal]);
      return true;
    },
    startServer: async () => ({
      ok: false as const,
      error: { code: 'STIM_METRO_TIMEOUT', message: 'The dev server did not answer.', remedy: 'Run `stim logs`.' },
      lines: [],
    }),
    verifyLaunched: async (args: VerifyArgs = {}) => {
      calls.verify.push(args);
      return { verified: true, waitedMs: 3100, timedOut: false, mode: null };
    },
    followHostedLaunchLogs: () => ({
      readDeviceRecords: () => [],
      readNativeCrashes: () => [],
      deviceLogsThrough: () => null,
      processAlive: async () => null,
      stop: () => {},
    }),
    ensureStorage: async (dir: string) => {
      calls.ensureStorage.push(dir);
    },
    out: (line: string) => stderr.push(line),
    emit: (line: string) => stdout.push(line),
    ...overrides,
  };
  currentFingerprint = options.fingerprint as NonNullable<ReactNativeAndroidDependencies['fingerprint']>;
  const ensureDevice = options.ensureDevice;
  return {
    calls,
    stderr,
    stdout,
    run: () =>
      runAndroid({
        context: testContext(),
        ...options,
        install: async (args) => options.install(args),
        launch: async (args) => options.launch(args),
        launchRelease: async (args) => options.launchRelease(args),
        projectRegistry:
          options.projectRegistry ??
          createProjectRegistry(
            projectIntegrations.map((integration) =>
              integration.id !== 'react-native'
                ? integration
                : {
                    ...integration,
                    inspect: (path) => {
                      const match = integration.inspect(path);
                      return match
                        ? {
                            ...match,
                            android: async (resolved) =>
                              reactNativeAndroidProject(path, resolved, { platform: 'linux', ...options }),
                          }
                        : null;
                    },
                  },
            ),
          ),
        ensureDevice: async (args) => {
          const device = await ensureDevice(args);
          if (device.owned) setDevice(root, 'android', device, args.slot);
          return device;
        },
      }),
  };
}

test('a patch newer than the install prevents storing a local Android build', async () => {
  mkdirSync(join(root, 'node_modules'), { recursive: true });
  writeFileSync(join(root, 'node_modules', '.modules.yaml'), 'layoutVersion: 5\n');
  const old = new Date(Date.now() - 60_000);
  utimesSync(join(root, 'node_modules', '.modules.yaml'), old, old);
  mkdirSync(join(root, 'patches'), { recursive: true });
  writeFileSync(join(root, 'patches', 'fixture.patch'), 'fixture patch\n');
  const h = harness();
  const result = await h.run();
  expect(result.ok).toBe(true);
  expect(h.calls.storeCached).toEqual([]);
  expect(h.stderr.some((line) => line.includes('changed after the last install'))).toBe(true);
});

test.each([false, true])('the Android API preserves retained Metro cleanup after cancellation=%s', async (cancel) => {
  const admission = vi.spyOn(await import('../daemon/client.ts'), 'beforeCommand').mockResolvedValue();
  const controller = new AbortController();
  const retainedClaimRoots = [join(home, 'retained-metro')];
  const adapter = vi.spyOn(androidOperation, 'runAndroidOperation').mockImplementation((context) =>
    harness({
      context,
      resolveMetro: async () => ({ missing: true }),
      startServer: async () => {
        if (cancel) {
          operationState(context).cancelled = 'interrupted';
          controller.abort();
        }
        return {
          ok: false,
          error: { code: 'STIM_CLAIM_UNAVAILABLE', message: 'Metro cleanup is unresolved.', remedy: 'Recover Metro.' },
          retainedClaimRoots,
          lines: [],
        };
      },
    }).run(),
  );
  try {
    await expect(
      createStim({ projectRoot: root, admission: 'none' }).run({ platform: 'android', signal: controller.signal }),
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

test('android.gradleRoot reaches the Gradle build and the cache key', async () => {
  rmSync(join(home, 'sdk'), { recursive: true });
  mkdirSync(join(root, 'native', 'app'), { recursive: true });
  writeFileSync(join(root, 'native', 'settings.gradle'), '');
  writeFileSync(join(root, 'native', 'local.properties'), 'sdk.dir=/project-sdk');
  writeFileSync(join(root, 'native', 'app', 'build.gradle'), '');
  const h = harness({ resolveSettingsFor: () => ({ android: { gradleRoot: 'native' } }) });
  await h.run();
  expect(h.calls.build[0]).toMatchObject({
    layout: { gradleRoot: realpathSync(join(root, 'native')), module: ':app', custom: true },
  });
  expect(String(h.calls.resolveCached[0]?.[1])).toContain('-gradle-');
});

test('an invalid Android pool bound refuses before device creation and emits one JSON error', async () => {
  process.env.STIM_POOL_ANDROID_PARKED_MAX = '-1';
  try {
    const h = harness({ json: true });
    const result = await h.run();
    expect(result.error?.code).toBe('STIM_BAD_ARG');
    expect(result.error?.message).toContain('STIM_POOL_ANDROID_PARKED_MAX');
    expect(h.calls.ensureDevice).toEqual([]);
    expect(h.stdout).toHaveLength(1);
    expect(JSON.parse(h.stdout[0]!)).toMatchObject({ code: 'STIM_BAD_ARG' });
  } finally {
    delete process.env.STIM_POOL_ANDROID_PARKED_MAX;
  }
});

test('a missing local Android SDK refuses before Metro or device setup', async () => {
  rmSync(join(home, 'sdk'), { recursive: true });
  const h = harness({ json: true });
  const result = await h.run();
  expect(result.error).toMatchObject({
    code: 'STIM_BUILD_FAILED',
    message: `No Android SDK at ${join(home, 'sdk')}.`,
    remedy: expect.stringContaining('android/local.properties'),
  });
  expect(h.calls.metro).toEqual([]);
  expect(h.calls.ensureDevice).toEqual([]);
  expect(h.calls.prebuild).toEqual([]);
  expect(h.calls.build).toEqual([]);
  expect(JSON.parse(h.stdout.at(-1) ?? '')).toMatchObject({ code: 'STIM_BUILD_FAILED' });
});

test('a Windows project root with no room for the NDK object paths refuses before any emulator is prepared', async () => {
  const longRoot = join(root, 'p'.repeat(60));
  mkdirSync(join(longRoot, 'android', 'app'), { recursive: true });
  writeFileSync(
    join(longRoot, 'package.json'),
    JSON.stringify({ name: 'app', dependencies: { 'react-native': '0.81.0' } }),
  );
  writeFileSync(join(longRoot, 'android', 'app', 'build.gradle'), 'android {\n  namespace "com.example.app"\n}\n');
  upsertProject(longRoot, { metroPort: 8082 });
  const h = harness({
    root: longRoot,
    platform: 'win32',
    json: true,
    resolveMetro: async (port: number) => {
      h.calls.metro.push([port, longRoot]);
      return { metro: { pid: 41233, leader: 41233, cwd: longRoot } };
    },
  });
  const result = await h.run();
  expect(result.error).toMatchObject({ code: 'STIM_PATH_TOO_LONG', remedy: expect.stringContaining('C:\\src') });
  expect(result.error?.message).toContain(longRoot);
  expect(h.calls.metro).toEqual([]);
  expect(h.calls.ensureDevice).toEqual([]);
  expect(h.calls.booted).toEqual([]);
  expect(h.calls.build).toEqual([]);
  expect(JSON.parse(h.stdout.at(-1) ?? '')).toMatchObject({ code: 'STIM_PATH_TOO_LONG' });
});

describe('adopted Android installs', () => {
  afterEach(() => resetExecutor());

  test.each(['same', 'different', 'signature', 'downgrade', 'cleanup-failed', 'error', 'install-failed'] as const)(
    'cleanup precedes install and only matching APK bytes skip installation: %s',
    async (mode) => {
      const apkPath = fakeApk();
      const device = { avdName: 'stim-adopted', consolePort: 5584, owned: true, adoptionPending: true, adopted: true };
      upsertProject(root, { platforms: { android: device } });
      const commands: string[] = [];
      let installs = 0;
      setExecutor(
        makeExecutor({
          runFileQuiet: (_file, args = []) => (args.join(' ').includes('emu avd name') ? 'stim-adopted\nOK' : null),
          runFile(file, args = []) {
            if (args[0] === '-list-avds') return 'stim-adopted';
            if (args[0] === 'devices') return 'List of devices attached\nemulator-5584\tdevice';
            const cmd = [file, ...args].join(' ');
            commands.push(cmd);
            if (args.includes('list')) return 'package:com.example.app\npackage:com.example.other';
            if (args.includes('clear')) {
              if (mode === 'error')
                throw Object.assign(new Error('adb command failed'), {
                  stdout: 'SecurityException: permission denied',
                });
              return mode === 'cleanup-failed' ? 'Failed' : 'Success';
            }
            if (args.includes('uninstall')) return 'Success';
            if (args.includes('df')) return DF_ROOMY;
            if (args.includes('path')) return 'package:/data/app/base.apk';
            if (args.includes('sha256sum'))
              return `${mode === 'same' ? hashFile(apkPath) : '0'.repeat(64)}  /data/app/base.apk`;
            if (args.includes('install')) {
              installs++;
              if (mode === 'install-failed') throw new Error('INSTALL_FAILED_INVALID_APK');
              if (installs === 1 && mode === 'signature') throw new Error('INSTALL_FAILED_UPDATE_INCOMPATIBLE');
              if (installs === 1 && mode === 'downgrade') throw new Error('INSTALL_FAILED_VERSION_DOWNGRADE');
              return 'Success';
            }
            throw new Error(`Unexpected runFile: ${cmd}`);
          },
        }),
      );
      const h = harness({ ensureDevice: async () => device, resolveCached: () => apkPath, install: installAndroidApp });
      const result = await h.run();
      const cleanupFailed = mode === 'cleanup-failed' || mode === 'error';
      const failed = cleanupFailed || mode === 'install-failed';
      expect(result.error?.message?.includes('SecurityException: permission denied')).toBe(
        mode === 'error' ? true : failed ? false : undefined,
      );
      expect(result.ok).toBe(!failed);
      expect(result.error?.message?.includes('Could not clean com.example.app')).toBe(
        mode === 'cleanup-failed' ? true : failed ? false : undefined,
      );
      expect(h.calls.launch.length).toBe(failed ? 0 : 1);
      const clear = commands.indexOf('adb -s emulator-5584 shell pm clear com.example.app');
      const hash = commands.indexOf('adb -s emulator-5584 shell pm path com.example.app');
      expect(clear).toBeGreaterThanOrEqual(0);
      expect(hash > clear).toBe(!cleanupFailed);
      const conflict = mode === 'signature' || mode === 'downgrade';
      expect(installs).toBe(mode === 'same' || cleanupFailed ? 0 : conflict ? 2 : 1);
      expect(commands.includes('adb -s emulator-5584 uninstall com.example.app')).toBe(conflict);
      expect(h.stderr.some((line) => line.includes('already has this build'))).toBe(mode === 'same');
      expect(loadConfig()?.projects[root]?.platforms?.android?.adoptionPending).toBe(failed ? true : undefined);
    },
  );
});

describe('adopted Android installs with a recorded signed tail', () => {
  afterEach(() => resetExecutor());

  test.each([
    ['the installed APK has the same size and tail', 'same', 0],
    ['the installed APK has a different tail', 'different', 1],
  ] as const)('%s', async (_label, mode, expectedInstalls) => {
    const apkPath = fakeApk();
    const apk = writeSignedApk(apkPath);
    const device = { avdName: 'stim-adopted', consolePort: 5584, owned: true, adoptionPending: true, adopted: true };
    upsertProject(root, { platforms: { android: device } });
    const commands: string[] = [];
    let installs = 0;
    setExecutor(
      makeExecutor({
        runFileQuiet: (_file, args = []) => (args.join(' ').includes('emu avd name') ? 'stim-adopted\nOK' : null),
        runFile(file, args = []) {
          if (args[0] === '-list-avds') return 'stim-adopted';
          if (args[0] === 'devices') return 'List of devices attached\nemulator-5584\tdevice';
          commands.push([file, ...args].join(' '));
          if (args.includes('list')) return 'package:com.example.app';
          if (args.includes('clear')) return 'Success';
          if (args.join(' ').includes('tail -c'))
            return `path /data/app/base.apk\nsize ${apk.size}\n${mode === 'same' ? apk.tailSha256 : '0'.repeat(64)}  -\n`;
          if (args.includes('install')) {
            installs++;
            return 'Success';
          }
          throw new Error(`Unexpected runFile: ${commands.at(-1)}`);
        },
      }),
    );
    const h = harness({ ensureDevice: async () => device, resolveCached: () => apkPath, install: installAndroidApp });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(installs).toBe(expectedInstalls);
    expect(
      commands.some((command) => command.includes('shell sha256sum') || command.endsWith('pm path com.example.app')),
    ).toBe(false);
    expect(h.stderr.some((line) => line.includes('already has this build'))).toBe(mode === 'same');
  });
});

const DF_ROOMY =
  'Filesystem     1K-blocks    Used Available Use% Mounted on\n/dev/block/dm-5  5980136 2170152   3793600  37% /data';

describe('adopted Android storage', () => {
  afterEach(() => resetExecutor());

  function storageRun({
    free,
    insufficientInstalls = 0,
    wipeStatus = 'torn-down',
    rebootedAvd = 'emulator-5586',
  }: {
    free: number[];
    insufficientInstalls?: number;
    wipeStatus?: string;
    rebootedAvd?: string;
  }) {
    const apkPath = fakeApk();
    const device = { avdName: 'stim-adopted', consolePort: 5584, owned: true, adoptionPending: true, adopted: true };
    upsertProject(root, { platforms: { android: device } });
    const installs: string[] = [];
    const trims: string[] = [];
    const wipes: unknown[] = [];
    let boots = 0;
    setExecutor(
      makeExecutor({
        runFileQuiet: (_file, args = []) => (args.join(' ').includes('emu avd name') ? 'stim-adopted\nOK' : null),
        runFile(file, args = []) {
          if (args[0] === '-list-avds') return 'stim-adopted';
          if (args[0] === 'devices') return 'List of devices attached\nemulator-5584\tdevice';
          if (args.includes('list')) return 'package:com.example.app';
          if (args.includes('clear')) return 'Success';
          if (args.includes('path')) return '';
          if (args.includes('install')) {
            installs.push(args[1]!);
            if (installs.length <= insufficientInstalls) {
              throw new Error(
                'Failure [INSTALL_FAILED_INSUFFICIENT_STORAGE: Failed to override installation location]',
              );
            }
            return 'Success';
          }
          throw new Error(`Unexpected runFile: ${[file, ...args].join(' ')}`);
        },
      }),
    );
    const h = harness({
      ensureDevice: async () => device,
      resolveCached: () => apkPath,
      install: installAndroidApp,
      ensureDeviceBooted: async () => ({ ok: true, serial: boots++ === 0 ? 'emulator-5584' : 'emulator-5586' }),
      resolveAvdSerial: async () => ({ serial: boots > 1 ? rebootedAvd : 'emulator-5584' }),
      dataFreeBytes: async () => free.shift() ?? null,
      trimCaches: async (serial: string) => {
        trims.push(serial);
      },
      wipeDevice: (avdName: string, options: unknown) => {
        wipes.push([avdName, options]);
        return { status: wipeStatus, reason: 'emulator busy' };
      },
    });
    return { h, installs, trims, wipes };
  }

  const GB = 1024 ** 3;

  test.each([
    ['enough room', [8 * GB], 0, 0, ['emulator-5584']],
    ['room after trimming caches', [GB / 10, 8 * GB], 1, 0, ['emulator-5584']],
    ['a full emulator', [GB / 10, GB / 10], 1, 1, ['emulator-5586']],
  ] as const)('%s', async (_label, free, trimCount, wipeCount, installedOn) => {
    const { h, installs, trims, wipes } = storageRun({ free: [...free] });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(trims.length).toBe(trimCount);
    expect(wipes.length).toBe(wipeCount);
    for (const [avdName, options] of wipes as [string, unknown][]) {
      expect(avdName).toBe('stim-adopted');
      expect(options).toMatchObject({ wipe: true, owner: { projectPath: root } });
    }
    expect(installs).toEqual(installedOn);
    expect(h.stderr.some((line) => line.includes('wiping its user data'))).toBe(wipeCount > 0);
    expect(loadConfig()?.projects[root]?.platforms?.android?.adoptionPending).toBeUndefined();
  });

  test('a wipe that fails refuses the install and keeps adoption pending', async () => {
    const run = storageRun({ free: [GB / 10, GB / 10], wipeStatus: 'failed' });
    const result = await run.h.run();
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('STIM_INSTALL_FAILED');
    expect(result.error?.message).toMatch(/could not wipe it: emulator busy/);
    expect(run.installs).toEqual([]);
    expect(loadConfig()?.projects[root]?.platforms?.android?.adoptionPending).toBe(true);
  });

  test('a reboot that lands on another emulator refuses the install', async () => {
    const run = storageRun({ free: [GB / 10, GB / 10], rebootedAvd: 'emulator-5590' });
    const result = await run.h.run();
    expect(result.ok).toBe(false);
    expect(result.error?.message).toMatch(/emulator-5586 is not running stim-adopted after the wipe/);
    expect(run.installs).toEqual([]);
    expect(loadConfig()?.projects[root]?.platforms?.android?.adoptionPending).toBe(true);
  });

  test('a storage failure after the wipe is final and does not wipe again', async () => {
    const run = storageRun({ free: [GB / 10, GB / 10], insufficientInstalls: 1 });
    const result = await run.h.run();
    expect(result.ok).toBe(false);
    expect(run.wipes.length).toBe(1);
    expect(run.installs).toEqual(['emulator-5586']);
  });

  test.each([
    ['trimming caches frees enough', 1, 0, ['emulator-5584', 'emulator-5584']],
    ['only a wipe frees enough', 2, 1, ['emulator-5584', 'emulator-5584', 'emulator-5586']],
  ] as const)(
    'an insufficient-storage install retries after cleanup: %s',
    async (_label, failures, wipeCount, installs) => {
      const run = storageRun({ free: [8 * GB, GB / 10], insufficientInstalls: failures });
      const result = await run.h.run();
      expect(result.ok).toBe(true);
      expect(run.trims).toEqual(['emulator-5584']);
      expect(run.wipes.length).toBe(wipeCount);
      expect(run.installs).toEqual(installs);
    },
  );
});

const labelled = (lines: string[], label: string) => lines.filter((l) => l.startsWith(`  ${label}`));
const readState = () => JSON.parse(readFileSync(workspaceStateFile(root), 'utf-8'));

describe('explicit remote backend behavior', () => {
  function remoteHarness(backend: 'proxy' | 'eas', overrides: Record<string, unknown> = {}) {
    const selected: unknown[] = [];
    const remoteCalls: string[] = [];
    const h = harness({
      remoteDevice: backend,
      resolveRemoteDeviceContext: async (args: { backend?: unknown }) => {
        selected.push(args.backend);
        return {
          ctx: {
            root,
            label: 'app',
            sessionName: 'stim-app-abc123',
            backend: args.backend,
            easBin: '/bin/eas',
            agentDeviceBin: '/bin/agent-device',
          },
        };
      },
      ensureMetroReachable: async () => ({ ok: true as const }),
      resolveAvdSerial: never('local AVD resolution for a remote device'),
      remoteDeviceDeps: () => ({
        ctx: {
          root,
          label: 'app',
          sessionName: 'stim-app-abc123',
          backend,
          easBin: '/bin/eas',
          agentDeviceBin: '/bin/agent-device',
        },
        checkCapacity: async () => null,
        ensureDevice: async () => {
          remoteCalls.push('ensureDevice');
          return { deviceName: 'remote device', owned: true, remote: true };
        },
        ensureDeviceBooted: async () => {
          remoteCalls.push('ensureDeviceBooted');
          return { ok: true, serial: 'remote-42' };
        },
        install: (args: InstallArgs = {}) => {
          remoteCalls.push('install');
          return { ok: true, apkPath: args.apkPath ?? '' };
        },
        launch: () => {
          remoteCalls.push('launch');
          return { ok: true, mode: 'remote' };
        },
        createdSessionId: () => null,
        webPreviewUrl: () => null,
      }),
      resolveEasBin: () => ({ file: '/bin/eas', args: [] }),
      ...overrides,
    });
    return { h, selected, remoteCalls };
  }

  test.each(['proxy', 'eas'] as const)(
    '%s selects that backend and replaces only device operations',
    async (backend) => {
      let clock = Date.now();
      const { h, selected, remoteCalls } = remoteHarness(backend, {
        progress: { ...NO_BUILD_PROGRESS, durations: () => ({ install: 1000 }) },
        now: () => (clock += 1000),
      });
      const result = await h.run();
      const stats = readStats().record;
      expect(stats?.machine.android?.runs).toBe(1);
      expect(stats?.history).toBeUndefined();
      expect(result.ok).toBe(true);
      expect(result.facts?.devicePlacement?.decision).toBe(backend === 'eas' ? 'eas' : undefined);
      expect(result.facts?.devicePlacement?.machine).toBe(backend === 'eas' ? 'eas' : undefined);
      expect(selected).toEqual([backend]);
      expect(remoteCalls).toEqual(['ensureDevice', 'ensureDeviceBooted', 'install', 'launch']);
      expect(h.calls.ensureDevice).toEqual([]);
      expect(h.calls.fingerprint.length).toBe(2);
      expect(h.calls.verify[0]?.timeoutMs).toBe(20000);
    },
  );

  test.each([
    {
      backend: 'eas' as const,
      opts: { systemImage: 'system-images;android-36;google_apis;arm64-v8a' },
      given: '--system-image',
    },
    {
      backend: 'proxy' as const,
      opts: { systemImage: 'system-images;android-36;google_apis;arm64-v8a', deviceProfile: 'pixel_fold' },
      given: '--system-image and --device-profile',
    },
  ])('a $backend run refuses $given before any remote work', async ({ backend, opts, given }) => {
    const { h, selected, remoteCalls } = remoteHarness(backend, {
      json: true,
      ...opts,
      listSystemImages: never('the local system-image listing'),
      listDeviceProfiles: never('the avdmanager profile listing'),
    });
    expect((await h.run()).ok).toBe(false);
    const payload = JSON.parse(h.stdout[0] ?? '{}');
    expect(payload.code).toBe('STIM_BAD_ARG');
    expect(payload.message).toMatch(new RegExp(`^${given} appl(y|ies) only to a local owned Android emulator`));
    expect(selected).toEqual([]);
    expect(remoteCalls).toEqual([]);
  });

  test('the android.remote setting refuses --device-profile, and the AVD settings do not block a remote run', async () => {
    const viaSetting = harness({
      json: true,
      deviceProfile: 'pixel_fold',
      resolveSettingsFor: () => ({ android: { remote: 'proxy' } }),
    });
    expect((await viaSetting.run()).ok).toBe(false);
    expect(JSON.parse(viaSetting.stdout[0] ?? '{}').message).toMatch(/^--device-profile applies only/);

    const { h, remoteCalls } = remoteHarness('eas', {
      resolveSettingsFor: () => ({
        android: { systemImage: 'system-images;android-36;google_apis;arm64-v8a', deviceProfile: 'pixel_fold' },
      }),
    });
    expect((await h.run()).ok).toBe(true);
    expect(remoteCalls).toEqual(['ensureDevice', 'ensureDeviceBooted', 'install', 'launch']);
  });

  test('cleanAppState installs on a remote emulator without cleaning it', async () => {
    const reset = vi.spyOn(androidDevices, 'resetAdoptedAvd').mockResolvedValue();
    try {
      const { h, remoteCalls } = remoteHarness('eas', { cleanAppState: true });
      expect((await h.run()).ok).toBe(true);
      expect(remoteCalls).toEqual(['ensureDevice', 'ensureDeviceBooted', 'install', 'launch']);
      expect(reset).not.toHaveBeenCalled();
    } finally {
      reset.mockRestore();
    }
  });

  test('an emulator refused at device admission ends as STIM_AT_CAPACITY with its remedy', async () => {
    const atCapacity = {
      code: 'STIM_AT_CAPACITY',
      message: '4 Stim device(s) are already booted and concurrency.maxDevices is 4.',
      remedy: 'stop an environment (stim stop) or raise concurrency.maxDevices',
    };
    const atBoot = await harness({
      ensureDeviceBooted: async () => ({
        failed: true,
        code: atCapacity.code,
        reason: atCapacity.message,
        remedy: atCapacity.remedy,
      }),
    }).run();
    expect(atBoot.error).toMatchObject({ code: 'STIM_AT_CAPACITY', remedy: atCapacity.remedy });

    const atSetup = await harness({
      ensureDevice: async () => {
        throw new DeviceAdmissionRefusal(atCapacity);
      },
    }).run();
    expect(atSetup.error).toMatchObject({ code: 'STIM_AT_CAPACITY', remedy: atCapacity.remedy });
  });

  test('a remote ENOSPC boot failure keeps the remote-device remedy', async () => {
    const { h } = remoteHarness('proxy', {
      remoteDeviceDeps: () => ({
        ctx: {
          root,
          label: 'app',
          sessionName: 'stim-app-abc123',
          backend: 'proxy',
          easBin: null,
          agentDeviceBin: '/bin/agent-device',
        },
        checkCapacity: async () => null,
        ensureDevice: async () => ({ deviceName: 'remote device', owned: true, remote: true }),
        ensureDeviceBooted: async () => ({ failed: true, reason: 'ENOSPC: remote profile write failed' }),
        install: never('install'),
        launch: never('launch'),
        createdSessionId: () => null,
        webPreviewUrl: () => null,
      }),
    });

    const result = await h.run();
    expect(result.ok).toBe(false);
    expect(result.error?.message).toContain('ENOSPC');
    expect(result.error?.remedy).toMatch(/stim status/);
    expect(result.error?.remedy).not.toMatch(/~\/\.android\/avd|several GB/);
  });

  test.each(['install', 'launch'] as const)('a remote %s failure names the running session', async (step) => {
    const failing = () => ({ failed: true, code: 'STIM_INSTALL_FAILED', reason: `agent-device ${step} failed` });
    const { h } = remoteHarness('eas', {
      remoteDeviceDeps: () => ({
        ctx: {
          root,
          label: 'app',
          sessionName: 'stim-app-abc123',
          backend: 'eas',
          easBin: '/bin/eas',
          agentDeviceBin: '/bin/agent-device',
        },
        checkCapacity: async () => null,
        ensureDevice: async () => ({ deviceName: 'EAS Simulator', owned: true, remote: true }),
        ensureDeviceBooted: async () => ({ ok: true, serial: 'drs_42' }),
        install: step === 'install' ? failing : (args: InstallArgs = {}) => ({ ok: true, apkPath: args.apkPath ?? '' }),
        launch: step === 'launch' ? failing : () => ({ ok: true, mode: 'remote' }),
        createdSessionId: () => null,
        webPreviewUrl: () => null,
        failureRemedy: () => 'EAS Simulator session drs_42 is still running; run `stim stop` to end it.',
      }),
    });

    const result = await h.run();
    expect(result.ok).toBe(false);
    expect(result.error?.remedy).toContain('`stim stop`');
    expect(result.error?.remedy).not.toContain('adb');
  });

  test('a remote debug launch names the public Metro origin and attaches no adb collector', async () => {
    writeWorkspaceState(root, { collectors: { android: { pid: PREVIOUS_COLLECTOR_PID, startedAt: 'then' } } });
    const { h } = remoteHarness('eas', {
      verifyCollector: () => ({ status: 'ours' as const }),
      pidAlive: () => false,
      remoteDeviceDeps: () => ({
        ctx: {
          root,
          label: 'app',
          sessionName: 'stim-app-abc123',
          backend: 'eas',
          easBin: '/bin/eas',
          agentDeviceBin: '/bin/agent-device',
        },
        checkCapacity: async () => null,
        ensureDevice: async () => ({ deviceName: 'EAS Simulator', owned: true, remote: true }),
        ensureDeviceBooted: async () => ({ ok: true, serial: 'drs_42' }),
        install: (args: InstallArgs = {}) => ({ ok: true, apkPath: args.apkPath ?? '' }),
        launch: () => ({ ok: true, mode: 'openurl', jsLocation: 'https://metro.example.dev' }),
        createdSessionId: () => null,
        webPreviewUrl: () => null,
      }),
      startLogStream: never('the local adb collector'),
    });

    expect((await h.run()).ok).toBe(true);
    expect(labelled(h.stderr, 'metro').join('\n')).toContain('public origin https://metro.example.dev');
    expect(h.stderr.join('\n')).not.toContain('adb reverse');
    const records = parseNdjsonText(readFileSync(join(workspaceLogsDir(root), 'build-android.ndjson'), 'utf-8'));
    expect(records.map((record) => record.event)).not.toContain('debug_http_host_failed');
    expect(records.find((record) => record.event === 'collector_skipped')?.msg).toContain('remote session drs_42');
    expect(h.calls.kill).toEqual([[PREVIOUS_COLLECTOR_PID, 'SIGTERM']]);
  });

  test('switching to APKSim stops the emulator log collector left by the previous run', async () => {
    writeWorkspaceState(root, { collectors: { android: { pid: PREVIOUS_COLLECTOR_PID, startedAt: 'then' } } });
    const h = harness({
      resolveSettingsFor: () => ({ android: { runtime: 'apksim' } }),
      verifyCollector: () => ({ status: 'ours' as const }),
      pidAlive: () => false,
      startLogStream: never('the emulator adb collector'),
    });

    await h.run();
    expect(h.calls.kill).toEqual([[PREVIOUS_COLLECTOR_PID, 'SIGTERM']]);
  });

  test('android.remote selects the same explicit backend as the CLI', async () => {
    const selected: unknown[] = [];
    const h = harness({
      resolveSettingsFor: () => ({ android: { remote: 'proxy' } }),
      resolveRemoteDeviceContext: async (args: { backend?: unknown }) => {
        selected.push(args.backend);
        return { failed: 'stop after selection', remedy: 'test', code: 'TEST' };
      },
    });
    const result = await h.run();
    expect(result.ok).toBe(false);
    expect(selected).toEqual(['proxy']);
  });

  test('a wrong-typed known setting is refused before device work, with nothing on stdout', async () => {
    const h = harness({
      resolveSettingsFor: () => ({ android: { variant: {} } }),
      ensureDevice: never('the device'),
    });
    const result = await h.run();
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('STIM_BAD_ARG');
    expect(result.error?.message).toBe('Invalid android.variant setting {}. Expected a string.');
    expect(result.error?.remedy).toMatch(/guide settings/);
    expect(h.calls.ensureDevice).toEqual([]);
    expect(h.stdout).toEqual([]);
    expect(h.stderr.join('\n')).not.toContain('not read by Stim');
  });

  test('an invalid androidEmulatorApp machine setting is refused before device work', async () => {
    const h = harness({ ensureDevice: never('the device') });
    writeFileSync(join(home, 'config.json'), JSON.stringify({ ...loadConfig(), androidEmulatorApp: 'qt' }));
    const result = await h.run();
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('STIM_BAD_ARG');
    expect(result.error?.message).toMatch(/Invalid androidEmulatorApp/);
    expect(h.calls.ensureDevice).toEqual([]);
  });

  test('stim android warns about an unknown setting key', async () => {
    const h = harness({ resolveSettingsFor: () => ({ packageManager: 'pnpm' }) });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(h.stderr.join('\n')).toContain('setting "packageManager" is not read by Stim');
    expect(h.stdout.join('\n')).not.toContain('packageManager');
  });

  test('an invalid android.remote setting is a structured refusal', async () => {
    let resolved = false;
    const h = harness({
      resolveSettingsFor: () => ({ android: { remote: true } }),
      resolveRemoteDeviceContext: async () => {
        resolved = true;
        return { failed: 'must not run', remedy: '' };
      },
    });
    const result = await h.run();
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('STIM_BAD_ARG');
    expect(result.error?.message).toContain('Invalid android.remote setting');
    expect(resolved).toBe(false);
  });

  test('an invalid Android data partition size is refused before device work', async () => {
    const h = harness({
      resolveSettingsFor: () => ({ android: { dataPartitionSizeGb: 5 } }),
      ensureDevice: never('the device'),
    });
    const result = await h.run();
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('STIM_BAD_ARG');
    expect(result.error?.message).toContain('Invalid android.dataPartitionSizeGb setting');
    expect(result.error?.remedy).toContain('whole number of GiB');
    expect(h.calls.ensureDevice).toEqual([]);
  });

  test('an unsafe Android AVD config key is refused before device work', async () => {
    const h = harness({
      resolveSettingsFor: () => ({ android: { avdConfig: { 'image.sysdir.1': '/tmp/image' } } }),
      ensureDevice: never('the device'),
    });
    const result = await h.run();
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('STIM_BAD_ARG');
    expect(result.error?.message).toContain('Unsupported android.avdConfig key');
    expect(result.error?.remedy).toContain('documented android.avdConfig keys');
    expect(h.calls.ensureDevice).toEqual([]);
  });

  test('the local path does not resolve a remote backend', async () => {
    let resolved = false;
    const h = harness({
      resolveRemoteDeviceContext: async () => {
        resolved = true;
        return { failed: 'must not run', remedy: '' };
      },
    });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(resolved).toBe(false);
    expect(h.calls.ensureDevice.length).toBe(1);
  });

  test.each(['auto', 'remote', 'remote-only'] as const)(
    '--remote %s asks automatic placement with that word',
    async (word) => {
      const automatic = vi
        .fn<typeof automaticDevicePlacement>()
        .mockRejectedValue(Object.assign(new Error('no host'), { code: 'STIM_HOSTING_REFUSED' }));
      const h = harness({ remoteDevice: word, automaticDevicePlacement: automatic });
      const result = await h.run();
      expect(result.ok).toBe(false);
      expect(automatic).toHaveBeenCalledWith(expect.objectContaining({ platform: 'android', placement: word }));
    },
  );

  test('auto on a full machine with remote.easFallback creates the EAS Simulator session --remote eas would', async () => {
    const backends: unknown[] = [];
    const checkEasFallback = vi.fn<() => Promise<{ usable: true }>>(async () => ({ usable: true }));
    const h = harness({
      remoteDevice: 'auto',
      resolveSettingsFor: () => ({ remote: { easFallback: true } }),
      checkEasFallback,
      automaticDevicePlacement: (args: Parameters<typeof automaticDevicePlacement>[0]) =>
        automaticDevicePlacement(args, {
          machines: () => [],
          peek: () => ({ count: 3, max: 3, queued: 0, localLive: false }),
          capacity: () => ({ cpus: 4, loadPerCore: 1, maxLoadPerCore: 2, builds: 0, maxBuilds: 3 }),
          memory: () => 'normal',
          budget: async () => null,
        }),
      resolveRemoteDeviceContext: async (args: { backend: unknown }) => {
        backends.push(args.backend);
        return {
          ctx: {
            root,
            label: 'app',
            sessionName: 'stim-app-abc123',
            backend: 'eas',
            easBin: '/bin/eas',
            agentDeviceBin: '/bin/agent-device',
          },
        };
      },
      ensureMetroReachable: async () => ({ ok: true as const }),
      remoteDeviceDeps: () => ({
        ctx: {
          root,
          label: 'app',
          sessionName: 'stim-app-abc123',
          backend: 'eas',
          easBin: '/bin/eas',
          agentDeviceBin: '/bin/agent-device',
        },
        checkCapacity: async () => null,
        ensureDevice: async () => ({ deviceName: 'EAS Simulator', owned: true, remote: true }),
        ensureDeviceBooted: async () => ({ ok: true, serial: 'drs_42' }),
        install: (args: InstallArgs = {}) => ({ ok: true, apkPath: args.apkPath ?? '' }),
        launch: () => ({ ok: true, mode: 'remote' }),
        createdSessionId: () => 'drs_42',
        webPreviewUrl: () => null,
      }),
      resolveEasBin: () => ({ file: '/bin/eas', args: [] }),
    });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(checkEasFallback).toHaveBeenCalledWith(expect.objectContaining({ localOnlyFlags: [] }));
    expect(backends).toEqual(['eas']);
    expect(h.calls.ensureDevice).toEqual([]);
    expect(readWorkspaceState(root)?.android).toMatchObject({ devicePlacement: { decision: 'eas', machine: 'eas' } });
  });

  test('remote debug validates local and public Metro before creating a session', async () => {
    const order: string[] = [];
    const h = harness({
      remoteDevice: 'eas',
      resolveMetro: async () => {
        order.push('localMetro');
        return { metro: { pid: 41233, leader: 41233, cwd: root } };
      },
      resolveRemoteDeviceContext: async () => {
        order.push('resolveBackend');
        return {
          ctx: {
            root,
            label: 'app',
            sessionName: 'stim-app-abc123',
            backend: 'eas',
            easBin: '/bin/eas',
            agentDeviceBin: '/bin/agent-device',
          },
        };
      },
      ensureMetroReachable: async () => {
        order.push('publicMetro');
        return { ok: true as const };
      },
      remoteDeviceDeps: () => ({
        ctx: {
          root,
          label: 'app',
          sessionName: 'stim-app-abc123',
          backend: 'eas',
          easBin: '/bin/eas',
          agentDeviceBin: '/bin/agent-device',
        },
        checkCapacity: async () => null,
        ensureDevice: async () => {
          order.push('ensureDevice');
          return { deviceName: 'EAS Simulator', owned: true, remote: true };
        },
        ensureDeviceBooted: async () => {
          order.push('ensureDeviceBooted');
          return { ok: true, serial: 'drs_42' };
        },
        install: (args: InstallArgs = {}) => ({ ok: true, apkPath: args.apkPath ?? '' }),
        launch: () => ({ ok: true, mode: 'remote' }),
        createdSessionId: () => 'drs_42',
        webPreviewUrl: () => null,
      }),
      resolveEasBin: () => ({ file: '/bin/eas', args: [] }),
      warmMetro: async () => {
        order.push('warmMetro');
      },
      fingerprint: async () => {
        order.push('fingerprint');
        return androidFingerprint(FINGERPRINT);
      },
    });

    expect((await h.run()).ok).toBe(true);
    expect(order.slice(0, 6)).toEqual([
      'resolveBackend',
      'localMetro',
      'publicMetro',
      'ensureDevice',
      'warmMetro',
      'fingerprint',
    ]);
    expect(order.indexOf('ensureDeviceBooted')).toBeGreaterThan(order.lastIndexOf('fingerprint'));
  });

  test('a failed public Metro gate starts no remote session or device operation', async () => {
    const remoteCalls: string[] = [];
    const h = harness({
      remoteDevice: 'eas',
      resolveRemoteDeviceContext: async () => ({
        ctx: {
          root,
          label: 'app',
          sessionName: 'stim-app-abc123',
          backend: 'eas',
          easBin: '/bin/eas',
          agentDeviceBin: '/bin/agent-device',
        },
      }),
      ensureMetroReachable: async () => ({
        failed: 'The public Metro origin is unavailable.',
        remedy: 'Run `stim start --remote`.',
        code: 'STIM_REMOTE_METRO_UNREACHABLE',
      }),
      remoteDeviceDeps: () => ({
        ctx: {
          root,
          label: 'app',
          sessionName: 'stim-app-abc123',
          backend: 'eas',
          easBin: '/bin/eas',
          agentDeviceBin: '/bin/agent-device',
        },
        checkCapacity: async () => null,
        ensureDevice: async () => {
          remoteCalls.push('ensureDevice');
          return { deviceName: 'EAS Simulator', owned: true, remote: true };
        },
        ensureDeviceBooted: async () => {
          remoteCalls.push('ensureDeviceBooted');
          return { ok: true, serial: 'drs_42' };
        },
        install: () => {
          remoteCalls.push('install');
          return { ok: true };
        },
        launch: () => {
          remoteCalls.push('launch');
          return { ok: true, mode: 'remote' };
        },
        createdSessionId: () => 'drs_42',
        webPreviewUrl: () => null,
      }),
      resolveEasBin: () => ({ file: '/bin/eas', args: [] }),
      warmMetro: never('prefetch before public Metro verifies'),
      fingerprint: never('fingerprint'),
    });

    const result = await h.run();
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('STIM_REMOTE_METRO_UNREACHABLE');
    expect(remoteCalls).toEqual([]);
    expect(existsSync(workspaceStateFile(root)) ? readState().remoteDevice : undefined).toBeUndefined();
  });

  test('an unusable remote setup refuses before the EAS build is resolved', async () => {
    const resolveEasDevelopmentBuild = vi.fn<
      NonNullable<NonNullable<Parameters<typeof runAndroid>[0]>['resolveEasDevelopmentBuild']>
    >(async () => null);
    const h = harness({
      remoteDevice: 'eas',
      easProfile: 'development',
      resolveEasDevelopmentBuild,
      resolveRemoteDeviceContext: async () => ({
        failed: 'eas-cli 21.5.0 has no EAS Simulator commands.',
        remedy: 'Upgrade eas-cli.',
        code: 'STIM_REMOTE_EAS_UNAVAILABLE',
      }),
    });

    const result = await h.run();
    expect(result).toMatchObject({ ok: false, error: { code: 'STIM_REMOTE_EAS_UNAVAILABLE' } });
    expect(resolveEasDevelopmentBuild).not.toHaveBeenCalled();
  });

  test('an EAS session is recorded after boot and survives a later install failure', async () => {
    const order: string[] = [];
    const h = harness({
      remoteDevice: 'eas',
      resolveRemoteDeviceContext: async () => ({
        ctx: {
          root,
          label: 'app',
          sessionName: 'stim-app-abc123',
          backend: 'eas',
          easBin: '/bin/eas',
          agentDeviceBin: '/bin/agent-device',
        },
      }),
      ensureMetroReachable: async () => ({ ok: true as const }),
      remoteDeviceDeps: () => ({
        ctx: {
          root,
          label: 'app',
          sessionName: 'stim-app-abc123',
          backend: 'eas',
          easBin: '/bin/eas',
          agentDeviceBin: '/bin/agent-device',
        },
        checkCapacity: async () => null,
        ensureDevice: async () => ({ deviceName: 'EAS Simulator', owned: true, remote: true }),
        ensureDeviceBooted: async () => {
          order.push('boot');
          return { ok: true, serial: 'drs_42' };
        },
        install: () => {
          order.push('install');
          return { failed: true, code: 'STIM_INSTALL_FAILED', reason: 'Remote daemon is unavailable' };
        },
        launch: never('launch'),
        createdSessionId: () => {
          order.push('sessionId');
          return 'drs_42';
        },
        webPreviewUrl: () => null,
        failureRemedy: () => 'EAS Simulator session drs_42 is still running; run `stim stop` to end it.',
      }),
      resolveEasBin: () => ({ file: '/bin/eas', args: [] }),
      writeState: (projectRoot: string, patch: Record<string, unknown>) => {
        if ('remoteDevice' in patch) order.push('writeSession');
        return writeWorkspaceState(projectRoot, patch);
      },
      fingerprint: async () => {
        order.push('fingerprint');
        return androidFingerprint(FINGERPRINT);
      },
    });

    expect((await h.run()).ok).toBe(false);
    expect(order.slice(order.indexOf('boot'))).toEqual(['boot', 'sessionId', 'writeSession', 'install']);
    expect(readState().remoteDevice).toMatchObject({ platform: 'android', sessionId: 'drs_42' });
  });

  test.each(['proxy', 'eas'] as const)('a failed build boots no %s device', async (backend) => {
    const { h, remoteCalls } = remoteHarness(backend, {
      build: async () =>
        makeAndroidBuildFailure({ code: BUILD_ERROR, reason: 'Gradle failed.', durationMs: 1, lastLines: [] }),
    });

    expect((await h.run()).error?.code).toBe(BUILD_ERROR);
    expect(remoteCalls).toEqual(['ensureDevice']);
    expect(readState().remoteDevice).toBeUndefined();
  });

  test('a new EAS session starts in the device phase and records when it was created', async () => {
    const log: string[] = [];
    let clock = Date.parse('2026-09-25T14:51:27.000Z');
    const h = harness({
      remoteDevice: 'eas',
      progress: {
        step: (phase: string) => log.push(phase),
        miss: () => {},
        hit: () => {},
        output: () => {},
        deviceSetup: () => {},
        deviceSetupKnown: () => undefined,
        cacheEntry: () => {},
        activity: () => {},
        waitingOn: () => {},
        estimate: () => {},
        durations: () => ({}),
        clear: () => {},
      },
      now: () => clock,
      resolveRemoteDeviceContext: async () => ({
        ctx: {
          root,
          label: 'app',
          sessionName: 'stim-app-abc123',
          backend: 'eas',
          easBin: '/bin/eas',
          agentDeviceBin: '/bin/agent-device',
        },
      }),
      ensureMetroReachable: async () => ({ ok: true as const }),
      remoteDeviceDeps: () => ({
        ctx: {
          root,
          label: 'app',
          sessionName: 'stim-app-abc123',
          backend: 'eas',
          easBin: '/bin/eas',
          agentDeviceBin: '/bin/agent-device',
        },
        checkCapacity: async () => null,
        ensureDevice: async () => ({ deviceName: 'EAS Simulator', owned: true, remote: true }),
        ensureDeviceBooted: async () => {
          log.push('boot');
          return { ok: true, serial: 'drs_42' };
        },
        install: (args: InstallArgs = {}) => ({ ok: true, apkPath: args.apkPath ?? '' }),
        launch: () => ({ ok: true, mode: 'remote' }),
        createdSessionId: () => 'drs_42',
        webPreviewUrl: () => null,
      }),
      resolveEasBin: () => ({ file: '/bin/eas', args: [] }),
      writeState: (projectRoot: string, patch: Record<string, unknown>) => writeWorkspaceState(projectRoot, patch),
      fingerprint: async () => {
        clock = Date.parse('2026-09-25T14:59:27.000Z');
        return androidFingerprint(FINGERPRINT);
      },
    });

    expect((await h.run()).ok).toBe(true);
    expect(log[log.indexOf('boot') - 1]).toBe('device');
    expect(readState().remoteDevice).toMatchObject({ sessionId: 'drs_42', startedAt: '2026-09-25T14:59:27.000Z' });
  });

  test('a state write failure stops only the EAS session created by this run', async () => {
    const abandoned: string[] = [];
    const h = harness({
      remoteDevice: 'eas',
      resolveRemoteDeviceContext: async () => ({
        ctx: {
          root,
          label: 'app',
          sessionName: 'stim-app-abc123',
          backend: 'eas',
          easBin: '/bin/eas',
          agentDeviceBin: '/bin/agent-device',
        },
      }),
      ensureMetroReachable: async () => ({ ok: true as const }),
      remoteDeviceDeps: () => ({
        ctx: {
          root,
          label: 'app',
          sessionName: 'stim-app-abc123',
          backend: 'eas',
          easBin: '/bin/eas',
          agentDeviceBin: '/bin/agent-device',
        },
        checkCapacity: async () => null,
        ensureDevice: async () => ({ deviceName: 'EAS Simulator', owned: true, remote: true }),
        ensureDeviceBooted: async () => ({ ok: true, serial: 'drs_42' }),
        install: never('install'),
        launch: never('launch'),
        createdSessionId: () => 'drs_42',
        abandonCreatedSession: () => {
          abandoned.push('drs_42');
          return { ok: true as const, sessionId: 'drs_42' };
        },
        webPreviewUrl: () => null,
      }),
      resolveEasBin: () => ({ file: '/bin/eas', args: [] }),
      writeState: (projectRoot: string, patch: Record<string, unknown>) => {
        if ('remoteDevice' in patch) throw new Error('disk full');
        return writeWorkspaceState(projectRoot, patch);
      },
    });

    const result = await h.run();

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('STIM_REMOTE_SESSION_STATE');
    expect(result.error?.message).toContain('drs_42');
    expect(result.error?.message).toContain('stopped');
    expect(abandoned).toEqual(['drs_42']);
  });

  test('an unconfirmed cleanup reports the unmanaged EAS session and manual remedy', async () => {
    const h = harness({
      remoteDevice: 'eas',
      resolveRemoteDeviceContext: async () => ({
        ctx: {
          root,
          label: 'app',
          sessionName: 'stim-app-abc123',
          backend: 'eas',
          easBin: '/bin/eas',
          agentDeviceBin: '/bin/agent-device',
        },
      }),
      ensureMetroReachable: async () => ({ ok: true as const }),
      remoteDeviceDeps: () => ({
        ctx: {
          root,
          label: 'app',
          sessionName: 'stim-app-abc123',
          backend: 'eas',
          easBin: '/bin/eas',
          agentDeviceBin: '/bin/agent-device',
        },
        checkCapacity: async () => null,
        ensureDevice: async () => ({ deviceName: 'EAS Simulator', owned: true, remote: true }),
        ensureDeviceBooted: async () => ({ ok: true, serial: 'drs_unmanaged' }),
        install: never('install'),
        launch: never('launch'),
        createdSessionId: () => 'drs_unmanaged',
        abandonCreatedSession: () => ({
          failed: true as const,
          code: 'STIM_REMOTE_SESSION_CLEANUP',
          reason: 'Session drs_unmanaged still bills.',
          remedy: 'Run `eas simulator:stop --id drs_unmanaged`.',
          sessionId: 'drs_unmanaged',
        }),
        webPreviewUrl: () => null,
      }),
      resolveEasBin: () => ({ file: '/bin/eas', args: [] }),
      writeState: (projectRoot: string, patch: Record<string, unknown>) => {
        if ('remoteDevice' in patch) throw new Error('disk full');
        return writeWorkspaceState(projectRoot, patch);
      },
    });

    const result = await h.run();

    expect(result.ok).toBe(false);
    expect(result.error).toEqual({
      code: 'STIM_REMOTE_SESSION_CLEANUP',
      message: expect.stringContaining('drs_unmanaged'),
      remedy: 'Run `eas simulator:stop --id drs_unmanaged`.',
    });
  });

  test('concurrent remote runs create one durable EAS session', async () => {
    let creations = 0;
    let deviceEntries = 0;
    let releaseFirst!: () => void;
    let firstCreated!: () => void;
    let bothAtDevice!: () => void;
    const firstCreatedPromise = new Promise<void>((resolve) => {
      firstCreated = resolve;
    });
    const bothAtDevicePromise = new Promise<void>((resolve) => {
      bothAtDevice = resolve;
    });
    const releaseFirstPromise = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const makeRun = () => {
      let created: string | null = null;
      return harness({
        remoteDevice: 'eas',
        resolveRemoteDeviceContext: async () => ({
          ctx: {
            root,
            label: 'app',
            sessionName: 'stim-app-abc123',
            backend: 'eas',
            easBin: '/bin/eas',
            agentDeviceBin: '/bin/agent-device',
          },
        }),
        ensureMetroReachable: async () => ({ ok: true as const }),
        remoteDeviceDeps: () => ({
          ctx: {
            root,
            label: 'app',
            sessionName: 'stim-app-abc123',
            backend: 'eas',
            easBin: '/bin/eas',
            agentDeviceBin: '/bin/agent-device',
          },
          checkCapacity: async () => null,
          ensureDevice: async () => {
            deviceEntries += 1;
            if (deviceEntries === 2) bothAtDevice();
            return { deviceName: 'EAS Simulator', owned: true, remote: true };
          },
          ensureDeviceBooted: async () => {
            const state = existsSync(workspaceStateFile(root)) ? readState() : null;
            const existing = state?.remoteDevice?.sessionId as string | undefined;
            if (existing) {
              created = null;
              return { ok: true, serial: existing };
            }
            creations += 1;
            created = `drs_${creations}`;
            if (creations === 1) {
              firstCreated();
              await releaseFirstPromise;
            }
            return { ok: true, serial: created };
          },
          install: (args: InstallArgs = {}) => ({ ok: true, apkPath: args.apkPath ?? '' }),
          launch: () => ({ ok: true, mode: 'remote' }),
          createdSessionId: () => created,
          abandonCreatedSession: () => ({ ok: true as const, sessionId: created ?? '' }),
          webPreviewUrl: () => null,
        }),
        resolveEasBin: () => ({ file: '/bin/eas', args: [] }),
        resolveCached: () => '/cache/app-debug.apk',
        build: never('build'),
      }).run();
    };

    const first = makeRun();
    await firstCreatedPromise;
    const second = makeRun();
    await bothAtDevicePromise;
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(creations).toBe(1);

    releaseFirst();
    expect((await first).ok).toBe(true);
    expect((await second).ok).toBe(true);
    expect(creations).toBe(1);
    expect(readState().remoteDevice).toMatchObject({ platform: 'android', sessionId: 'drs_1' });
  });

  test('the proxy backend creates no owned EAS session record', async () => {
    const { h } = remoteHarness('proxy');
    expect((await h.run()).ok).toBe(true);
    expect(readState().remoteDevice).toBeUndefined();
  });

  test('a reused EAS session keeps its original ownership timestamp', async () => {
    writeWorkspaceState(root, {
      remoteDevice: { platform: 'android', sessionId: 'drs_old', startedAt: '2026-08-27T12:00:00.000Z' },
    });
    const { h } = remoteHarness('eas', { writeState: never('a new ownership-state write') });

    expect((await h.run()).ok).toBe(true);
    expect(readState().remoteDevice).toEqual({
      platform: 'android',
      sessionId: 'drs_old',
      startedAt: '2026-08-27T12:00:00.000Z',
    });
  });

  test('remote release skips Metro and launches with the remote adapter', async () => {
    const remoteLaunches: LaunchArgs[] = [];
    const options = {
      remoteDevice: 'eas',
      variant: 'productionRelease',
      resolveMetro: never('the local Metro gate'),
      ensureMetroReachable: never('the public Metro gate'),
      resolveRemoteDeviceContext: async () => ({
        ctx: {
          root,
          label: 'app',
          sessionName: 'stim-app-abc123',
          backend: 'eas',
          easBin: '/bin/eas',
          agentDeviceBin: '/bin/agent-device',
        },
      }),
      remoteDeviceDeps: () => ({
        ctx: {
          root,
          label: 'app',
          sessionName: 'stim-app-abc123',
          backend: 'eas',
          easBin: '/bin/eas',
          agentDeviceBin: '/bin/agent-device',
        },
        checkCapacity: async () => null,
        ensureDevice: async () => ({ deviceName: 'EAS Simulator', owned: true, remote: true }),
        ensureDeviceBooted: async () => ({ ok: true, serial: 'drs_42' }),
        install: (args: InstallArgs = {}) => ({ ok: true, apkPath: args.apkPath ?? '' }),
        launch: (args: LaunchArgs = {}) => {
          remoteLaunches.push(args);
          return { ok: true, mode: 'remote' };
        },
        createdSessionId: () => 'drs_42',
        webPreviewUrl: () => null,
      }),
      resolveEasBin: () => ({ file: '/bin/eas', args: [] }),
      launchRelease: never('the local release launcher'),
      startLogStream: never('the local adb collector'),
      verifyReleaseLaunched: never('the local release verifier'),
    };
    const h = harness(options);

    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(remoteLaunches).toEqual([{ serial: 'drs_42', packageName: 'com.example.app', metroPort: null }]);
    expect(result.facts?.logs).toBeNull();
    expect(result.facts?.launched).toBe(LAUNCH_UNVERIFIED);
    expect(h.stderr.join('\n')).toContain('UNVERIFIED');
    expect(h.stdout[0]).toContain('-- launch UNVERIFIED');

    const json = harness({ ...options, json: true });
    expect((await json.run()).ok).toBe(true);
    expect(JSON.parse(json.stdout[0] ?? '{}')).toMatchObject({ launched: LAUNCH_UNVERIFIED, logs: null });
  });
});

describe('a cache hit', () => {
  test('skips the build entirely and installs the cached artifact', async () => {
    const cached = join(home, 'build-cache', 'android', CACHE_KEY, 'app-debug.apk');
    const h = harness({
      resolveCached: () => cached,
      build: never('the build'),
      prebuild: never('prebuild'),
      storeCached: never('storeBuild'),
    });
    const result = await h.run();

    expect(result.ok).toBe(true);
    expect(h.calls.install[0]?.apkPath).toBe(cached);
    assert(result.facts);
    expect(result.facts.cacheHit).toBe('local');
    expect(result.facts.appPath).toBe(cached);
    expect(labelled(h.stderr, 'fingerprint')[0]).toMatch(/a3f9b1\.\. hit/);
    expect(labelled(h.stderr, 'install')[0]).toMatch(/^  install {5}app-debug\.apk -> emulator-5584 /);
    expect(labelled(h.stderr, 'build').length).toBe(0);
  });

  test('prints the phases and one complete agent-facts block on stdout', async () => {
    const h = harness({ resolveCached: () => '/cache/app-debug.apk', build: never('the build') });
    await h.run();

    expect(labelled(h.stderr, 'device')[0]).toMatch(/stim-app-412 \(emulator-5584\) booted/);
    expect(labelled(h.stderr, 'metro')[0]).toMatch(/port 8082 \(pid 41233\)/);
    expect(labelled(h.stderr, 'launch')[0]).toMatch(/com\.example\.app/);
    expect(labelled(h.stderr, 'logs')[0]).toContain(workspaceLogsDir(root));
    expect(labelled(h.stderr, 'fingerprint')[0]).toMatch(/\(\d+m?\d*s\)$/);
    expect(labelled(h.stderr, 'device')[0]).toMatch(/booted \(\d+m?\d*s\)$/);
    expect(labelled(h.stderr, 'install')[0]).toMatch(/app-debug\.apk -> emulator-5584 \(\d+m?\d*s\)$/);
    expect(labelled(h.stderr, 'launch')[0]).toMatch(/\(\d+m?\d*s\)$/);
    expect(h.stdout.length).toBe(1);
    expect(h.stdout[0]).toMatch(/OK: com\.example\.app launched on emulator-5584/);
    expect(h.stdout[0]).toContain(phaseLine('device', 'stim-app-412 (emulator-5584)'));
    expect(h.stdout[0]).toContain(phaseLine('app', 'com.example.app'));
    expect(h.stdout[0]).toContain(phaseLine('metro', 'running on port 8082'));
    expect(h.stdout[0]).toContain(phaseLine('cache', 'cache hit'));
    expect(h.stdout[0]).toContain(phaseLine('logs', workspaceLogsDir(root)));
    expect(h.stderr.length <= 9).toBeTruthy();
  });

  test('--json puts the facts on stdout and nothing else', async () => {
    const timestamps = [1000, 1050, 1200, 1600];
    const h = harness({
      json: true,
      resolveCached: () => '/cache/app-debug.apk',
      build: never('the build'),
      now: () => timestamps.shift() ?? 1600,
    });
    const result = await h.run();
    expect(h.stdout.length).toBe(1);
    const stdout0 = h.stdout[0];
    assert(stdout0);
    expect(JSON.parse(stdout0)).toEqual({
      platform: 'android',
      buildMachine: 'auto',
      serial: 'emulator-5584',
      avdName: 'stim-app-412',
      deviceName: 'stim-app-412',
      systemImage: null,
      deviceProfile: null,
      fingerprint: FINGERPRINT,
      cacheKey: CACHE_KEY,
      variant: null,
      metroPort: 8082,
      cacheHit: 'local',
      cacheSkipped: false,
      waitedForBuild: null,
      appPath: '/cache/app-debug.apk',
      bundleId: 'com.example.app',
      installSkipped: false,
      launched: true,
      ccache: { status: 'not-run', hits: null, misses: null, hitRatePercent: null },
      debugHttpHost: '10.0.2.2:8082',
      debugHttpHostNote: null,
      devClientUrl: null,
      logs: workspaceLogsDir(root),
      agentDevice: { stateDir: workspaceAgentDeviceDir(root) },
      durationMs: 600,
    });
    assert(result.facts);
    expect(JSON.parse(stdout0)).toEqual(result.facts);
  });
});

describe('a cache miss', () => {
  test('builds, stores the result under the fingerprint key, and installs what it built', async () => {
    const h = harness();
    const result = await h.run();

    expect(result.ok).toBe(true);
    expect(h.calls.build.length).toBe(1);
    expect(h.calls.build[0]?.root).toBe(root);
    expect(h.calls.build[0]?.logWriter).toBeTruthy();
    expect(h.calls.storeCached[0]?.slice(0, 2)).toEqual(['android', CACHE_KEY]);
    expect(h.calls.install[0]?.apkPath).toBe(h.calls.storeCached[0]?.[2]);
    expect(labelled(h.stderr, 'fingerprint')[0]).toMatch(/miss/);
    expect(labelled(h.stderr, 'build')[0]).toMatch(/compiling debug with Gradle/);
    expect(labelled(h.stderr, 'build')[1]).toMatch(/^  build {7}ok \(2m41s\)$/);
    assert(result.facts);
    expect(result.facts.cacheHit).toBe(false);
  });

  test('the active record names the stored entry while the APK installs, before the run records its build', async () => {
    let installing: string | undefined;
    await withNativeBuildRun(
      testContext(),
      root,
      { command: 'android', platform: 'android', slot: 'default' },
      async (claim) => {
        const progress = startBuildProgress({ root, platform: 'android', slot: 'default', claim });
        try {
          const h = harness({
            progress,
            install: (args: InstallArgs = {}) => {
              installing = parseActiveBuild(readWorkspaceState(root)?.[ACTIVE_BUILD_KEY])?.cacheKey;
              return { ok: true, apkPath: args.apkPath ?? '' };
            },
          });
          expect((await h.run()).ok).toBe(true);
        } finally {
          progress.clear();
        }
      },
      { write: () => {} },
    );
    expect(installing).toBe(CACHE_KEY);
  });

  test('hands the resolved ccache environment to Gradle and reports its counts', async () => {
    const setup = {
      dir: join(home, 'ccache'),
      statsLog: join(home, 'ccache-stats.log'),
      env: { CMAKE_CXX_COMPILER_LAUNCHER: '/opt/homebrew/bin/ccache' },
    };
    const options: Record<string, unknown>[] = [];
    const h = harness({
      ccacheFor: () => setup,
      build: async (_args: BuildArgs = {}, opts: Record<string, unknown> = {}) => {
        options.push(opts);
        return makeAndroidBuildSuccess({
          apkPath: fakeApk(),
          durationMs: 161000,
          lastLines: [],
          ccache: { status: 'reported' as const, hits: 176, misses: 204, hitRatePercent: 46.3 },
          gradleTasks: { total: 1034, executed: 526, fromCache: 508, upToDate: 0 },
        });
      },
    });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(readBuildLedger().at(-1)).toMatchObject({
      compilerCache: { kind: 'ccache', hits: 176, total: 380 },
      gradleTasks: { total: 1034, executed: 526, fromCache: 508, upToDate: 0 },
    });
    expect(options[0]?.ccache).toBe(setup);
    assert(result.facts);
    expect(result.facts.ccache).toEqual({ status: 'reported', hits: 176, misses: 204, hitRatePercent: 46.3 });
    expect(h.stderr).toContain(phaseLine('cache', 'compilation cache 176 hits / 204 misses (46.3%)'));
    expect(h.stdout.join('\n')).not.toContain('compilation cache');
  });

  test('builds only the ABI selected for an owned emulator and scopes the cache key', async () => {
    const abiKey = `${FINGERPRINT}-debug-sim-arm64-v8a`;
    const h = harness({
      json: true,
      deviceAbi: never('the owned emulator ABI query'),
      ensureDevice: async () => ({
        avdName: 'stim-app-412',
        consolePort: 5584,
        owned: true,
        systemImage: 'system-images;android-36;google_apis;arm64-v8a',
      }),
      loadProvider: never('the Expo build cache provider'),
    });

    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(h.calls.build[0]?.abi).toBe('arm64-v8a');
    expect(h.calls.resolveCached[0]).toEqual(['android', abiKey]);
    expect(h.calls.storeCached[0]?.slice(0, 2)).toEqual(['android', abiKey]);
    expect(result.facts?.cacheKey).toBe(abiKey);
    expect(JSON.parse(h.stdout[0] ?? '{}').cacheKey).toBe(abiKey);
    expect(readState().lastBuild.cacheKey).toBe(abiKey);
  });

  test.each([false, true])(
    'builds during a fresh emulator boot and gates installation (boot failure: %s)',
    async (failBoot) => {
      const boot = deferred<Awaited<ReturnType<typeof ensureOwnedDevice>>>();
      const building = deferred<BuildArgs>();
      void boot.promise.catch(() => {});
      const device = {
        avdName: 'stim-app-412',
        owned: true,
        setup: true,
        created: true,
        systemImage: 'system-images;android-36;google_apis;arm64-v8a',
      };
      const h = harness({
        ensureDevice: async ({ flags }: Parameters<typeof ensureOwnedDevice>[0]) => {
          expect(flags?.allowPendingAndroidBoot).toBe(true);
          return { ...device, androidBoot: boot.promise };
        },
        ensureDeviceBooted: never('a second emulator boot'),
        build: async (args) => {
          building.resolve(args);
          return makeAndroidBuildSuccess({ apkPath: fakeApk(), durationMs: 1, lastLines: [] });
        },
      });
      const run = h.run();
      try {
        const build = await Promise.race([
          building.promise,
          run.then(() => {
            throw new Error('The command finished before starting Gradle.');
          }),
        ]);
        expect(build.abi).toBe('arm64-v8a');
        expect(h.calls.install).toEqual([]);
      } finally {
        if (failBoot) boot.reject(new Error('emulator failed before readiness'));
        else boot.resolve({ ...device, serial: 'emulator-5584', consolePort: 5584 });
      }
      const result = await run;
      expect(result.ok).toBe(!failBoot);
      expect(result.error?.code).toBe(failBoot ? NO_DEVICE : undefined);
      expect(result.error?.message?.includes('failed before readiness')).toBe(failBoot ? true : undefined);
      expect(result.facts?.serial).toBe(failBoot ? undefined : 'emulator-5584');
      expect(h.calls.install).toHaveLength(failBoot ? 0 : 1);
    },
  );

  test('cancellation while waiting for a cold emulator prevents APK installation', async () => {
    const boot = deferred<Awaited<ReturnType<typeof ensureOwnedDevice>>>();
    const controller = new AbortController();
    const context = testContext({ signal: controller.signal });
    const device = { avdName: 'stim-app-412', owned: true, setup: true, created: true };
    const h = harness({
      context,
      ensureDevice: async () => ({ ...device, androidBoot: boot.promise }),
      ensureDeviceBooted: never('a second emulator boot'),
    });
    const run = withNativeBuildRun(context, root, { command: 'android', platform: 'android' }, () => h.run(), {
      write: () => {},
    });
    try {
      await vi.waitFor(() => expect(h.calls.build).toHaveLength(1));
      await vi.waitFor(() => expect(h.stderr).toContainEqual(expect.stringMatching(/build +ok/)));
      await new Promise<void>((resolve) => setImmediate(resolve));
      controller.abort('SIGINT');
    } finally {
      boot.resolve({ ...device, serial: 'emulator-5584', consolePort: 5584 });
    }
    expect((await run).error?.code).toBe('STIM_CANCELLED');
    expect(h.calls.install).toEqual([]);
    expect(h.calls.launch).toEqual([]);
  });

  test('keeps a universal Debug build when the owned emulator ABI is unknown', async () => {
    const h = harness({
      ensureDevice: async () => ({
        avdName: 'stim-app-412',
        consolePort: 5584,
        owned: true,
        systemImage: null,
      }),
    });

    expect((await h.run()).ok).toBe(true);
    expect(h.calls.build[0]?.abi).toBeNull();
    expect(h.calls.resolveCached[0]).toEqual(['android', CACHE_KEY]);
  });

  test('keeps Release builds universal even when the target ABI is known', async () => {
    const releaseKey = `${FINGERPRINT}-release-sim`;
    const h = harness({
      variant: 'release',
      ensureDevice: async () => ({
        avdName: 'stim-app-412',
        consolePort: 5584,
        owned: true,
        systemImage: 'system-images;android-36;google_apis;arm64-v8a',
      }),
    });

    expect((await h.run()).ok).toBe(true);
    expect(h.calls.build[0]?.abi).toBeNull();
    expect(h.calls.resolveCached[0]).toEqual(['android', releaseKey]);
  });

  test('a cache that cannot be written is a warning, not a failed run', async () => {
    const h = harness({
      storeCached: () => {
        throw new Error('disk full');
      },
    });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(labelled(h.stderr, 'cache')).toContainEqual(expect.stringMatching(/disk full/));
  });

  test('an Expo project with no android/ prebuilds first, then builds', async () => {
    rmSync(join(root, 'android'), { recursive: true, force: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'app', dependencies: { expo: '54.0.0' } }));
    writeFileSync(
      join(root, 'app.json'),
      JSON.stringify({ expo: { name: 'app', android: { package: 'com.example.app' } } }),
    );
    const order: string[] = [];
    const h = harness({
      fingerprint: async () => androidFingerprint(FINGERPRINT, { native: 'generated' }),
      prebuild: async (..._args: unknown[]) => {
        order.push('prebuild');
        return { ok: true, durationMs: 12000 };
      },
      build: async () => {
        order.push('build');
        return makeAndroidBuildSuccess({ apkPath: fakeApk(), durationMs: 1000 });
      },
    });
    const result = await h.run();

    expect(result.ok).toBe(true);
    expect(order).toEqual(['prebuild', 'build']);
    expect(labelled(h.stderr, 'prebuild')[0]).toMatch(/android\/ generated \(12s\)/);
  });

  test('a bare project that already has android/ never prebuilds', async () => {
    const h = harness({ prebuild: never('prebuild') });
    expect((await h.run()).ok).toBe(true);
  });
});

describe('APKSim placement', () => {
  beforeEach(() => {
    writeConfigSetting({ scope: 'workspace', projectPath: root }, 'android.runtime', 'apksim');
  });

  test('revive checks the local APKSim device even when remote.build names a machine', async () => {
    writeConfigSetting({ scope: 'machine' }, 'remote.build', 'mini');
    const context = testContext({ cwd: root, projectRoot: root });
    const result = await reviveDeps(context).run('android', root, {
      slot: 'default',
      expectedDevice: 'apksim:stim-012345abcdef',
      configuration: null,
      installedApp: { appId: 'com.example.app', kind: 'embedded-js' },
      recordedBuild: null,
    });
    expect(result).toMatchObject({ ok: false, error: { code: 'STIM_DEVICE_LOST' } });
  });

  test('automatic placement builds locally without looking for a host', async () => {
    writeConfigSetting({ scope: 'workspace', projectPath: root }, 'android.remote', 'auto');
    writeConfigSetting({ scope: 'machine' }, 'remote.build', 'auto');
    const preflight = vi.spyOn(await import('../apksim/runtime.ts'), 'apkSimPreflight').mockReturnValue(null);
    onTestFinished(() => {
      preflight.mockRestore();
    });
    const build = vi.fn<() => Promise<AndroidBuildFailure>>(async () =>
      makeAndroidBuildFailure({ code: BUILD_ERROR, reason: 'Gradle failed.', durationMs: 1, lastLines: [] }),
    );
    const h = harness({
      build,
      automaticDevicePlacement: never('automatic device placement'),
      prepareHostedAndroid: never('hosting prepare'),
      ensureDevice: never('AVD creation'),
    });
    expect(await h.run()).toMatchObject({ ok: false, error: { code: BUILD_ERROR } });
    expect(build).toHaveBeenCalledOnce();
  });

  test.each([
    ['before resume', false, /^Run `stim android` again\..*android\.runtime emulator --scope workspace/],
    ['after resume', true, /^Set android\.runtime to emulator/],
  ] as const)('a headless engine that keeps crashing %s names the next step', async (_, resumed, remedy) => {
    const runtime = await import('../apksim/runtime.ts');
    const preflight = vi.spyOn(runtime, 'apkSimPreflight').mockReturnValue(null);
    const launch = vi.spyOn(runtime, 'launchApkSim').mockImplementation(({ retry }) =>
      runtime.runApkSimStartup({
        windowed: false,
        retry,
        start: async () => {
          throw new Error('APKSim exited during launch.');
        },
        read: () => ({ resumed, exit: { code: 1, signal: null, engineSignal: 11 } }),
        stop: async () => {
          setImmediate(() => vi.advanceTimersByTime(500));
          return false;
        },
      }),
    );
    onTestFinished(() => {
      preflight.mockRestore();
      launch.mockRestore();
    });
    const h = harness({ ensureDevice: never('AVD creation'), install: never('adb install') });
    expect(await h.run()).toMatchObject({
      ok: false,
      error: { code: 'STIM_LAUNCH_FAILED', remedy: expect.stringMatching(remedy) },
    });
  });

  test.each([
    ['android.remote', {}],
    ['--remote', { remoteDevice: 'mini' }],
    ['remote.build', {}],
    ['--remote-build', { buildMachine: 'mini' }],
    ['STIM_REMOTE_BUILD', {}],
  ] as const)('refuses the machine named by %s', async (source, options) => {
    if (source === 'android.remote' || source === 'remote.build')
      writeConfigSetting({ scope: 'machine' }, source, 'mini');
    if (source === 'STIM_REMOTE_BUILD') {
      vi.stubEnv(source, 'mini');
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });
    }
    const h = harness({ ...options, prepareHostedAndroid: never('hosting prepare') });
    expect(await h.run()).toMatchObject({
      ok: false,
      error: { code: 'STIM_BAD_ARG', message: expect.stringContaining(source + ' selects mini') },
    });
  });
});

describe('owned AVD identity after the build', () => {
  test('an unchanged serial refuses when the workspace AVD assignment changes during the build', async () => {
    const replacement = { avdName: 'stim-replacement', consolePort: 5586, owned: true };
    const h = harness({
      build: async () => {
        setDevice(root, 'android', replacement);
        return makeAndroidBuildSuccess({ apkPath: fakeApk(), durationMs: 161000, lastLines: [] });
      },
    });
    const result = await h.run();
    expect(result.error?.code).toBe(NO_DEVICE);
    expect(h.calls.install).toEqual([]);
    expect(h.calls.launch).toEqual([]);
    expect(loadConfig()?.projects[root]?.platforms?.android).toEqual(replacement);
  });

  test('an emulator restart during the build retargets install, launch, collection, and output', async () => {
    const device = { avdName: 'stim-app-412', consolePort: 5584, owned: true };
    setDevice(root, 'android', device);
    let currentSerial = 'emulator-5584';
    const resolutions: string[] = [];
    const readySerials: string[] = [];
    const h = harness({
      json: true,
      build: async () => {
        currentSerial = 'emulator-5586';
        return makeAndroidBuildSuccess({ apkPath: fakeApk(), durationMs: 161000, lastLines: [] });
      },
      resolveAvdSerial: async (avdName: string) => {
        expect(avdName).toBe(device.avdName);
        resolutions.push(currentSerial);
        return { serial: currentSerial };
      },
      waitForDeviceBoot: async (serial: string) => {
        readySerials.push(serial);
        return { ok: true };
      },
    });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(resolutions).toEqual(['emulator-5586', 'emulator-5586']);
    expect(readySerials).toEqual(['emulator-5586']);
    expect(h.calls.install.map((call) => call.serial)).toEqual(['emulator-5586']);
    expect(h.calls.launch.map((call) => [call.serial, call.metroPort])).toEqual([['emulator-5586', 8082]]);
    expect(JSON.stringify(h.calls.logStarts)).toContain('emulator-5586');
    expect(JSON.stringify(h.calls.logStarts)).not.toContain('emulator-5584');
    expect(loadConfig()?.projects[root]?.platforms?.android).toEqual({ ...device, consolePort: 5586 });
    expect(readState().launches.android.deviceId).toBe('emulator-5586');
    expect(result.facts?.serial).toBe('emulator-5586');
    expect(h.stdout).toHaveLength(1);
    expect(JSON.parse(h.stdout[0]!).serial).toBe('emulator-5586');
  });

  test.each(['missing', 'notRunning', 'notOwned', 'probe-failed', 'not-ready', 'changed-again'] as const)(
    '%s refuses installation after the build and retains the owned AVD record',
    async (failure) => {
      const device = { avdName: 'stim-app-412', consolePort: 5584, owned: true };
      setDevice(root, 'android', device);
      let probes = 0;
      const h = harness({
        resolveAvdSerial: async () => {
          probes++;
          if (failure === 'probe-failed') throw new Error('AVD lookup timed out');
          if (failure === 'missing' || failure === 'notRunning' || failure === 'notOwned') return { [failure]: true };
          return { serial: failure === 'changed-again' && probes > 1 ? 'emulator-5588' : 'emulator-5586' };
        },
        waitForDeviceBoot: async () => ({ ok: failure !== 'not-ready' }),
      });
      const result = await h.run();
      expect(result.ok).toBe(false);
      expect(result.error?.code).toBe(NO_DEVICE);
      expect(h.calls.build).toHaveLength(1);
      expect(h.calls.install).toEqual([]);
      expect(h.calls.launch).toEqual([]);
      expect(h.calls.booted).toHaveLength(1);
      expect(loadConfig()?.projects[root]?.platforms?.android).toEqual(device);
      expect(result.error?.remedy).toContain('stim android');
    },
  );
});

describe('product flavors (--variant / android.variant)', () => {
  const FLAVORED_KEY = `${FINGERPRINT}-productiondebug-sim`;

  function flavoredApk() {
    const dir = join(root, 'android', 'app', 'build', 'outputs', 'apk', 'production', 'debug');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, 'app-production-debug.apk');
    writeFileSync(path, 'apk');
    return path;
  }

  test('the android.variant setting drives the build variant, the flavored APK and a variant-scoped cache key', async () => {
    writeConfigSetting({ scope: 'workspace', projectPath: root }, 'android.variant', 'productionDebug');
    const h = harness({
      build: async (args: BuildArgs = {}) => {
        h.calls.build.push(args);
        return makeAndroidBuildSuccess({ apkPath: flavoredApk(), durationMs: 494000, lastLines: [] });
      },
    });
    const result = await h.run();

    expect(result.ok).toBe(true);
    expect(h.calls.build[0]?.variant).toBe('productionDebug');
    expect(h.calls.install[0]?.apkPath).toBe(
      join(root, 'android', 'app', 'build', 'outputs', 'apk', 'production', 'debug', 'app-production-debug.apk'),
    );
    expect(h.calls.resolveCached[0]).toEqual(['android', FLAVORED_KEY]);
    expect(h.calls.storeCached[0]?.slice(0, 2)).toEqual(['android', FLAVORED_KEY]);
    expect(FLAVORED_KEY).not.toBe(CACHE_KEY);
    assert(result.facts);
    expect(result.facts.variant).toBe('productionDebug');
  });

  test('the --variant flag beats the android.variant setting', async () => {
    writeConfigSetting({ scope: 'workspace', projectPath: root }, 'android.variant', 'previewDebug');
    const h = harness({ variant: 'productionDebug' });
    const result = await h.run();
    expect(h.calls.build[0]?.variant).toBe('productionDebug');
    expect(h.calls.resolveCached[0]).toEqual(['android', FLAVORED_KEY]);
    assert(result.facts);
    expect(result.facts.variant).toBe('productionDebug');
  });

  test('unset, the key and the payload are exactly the old defaults', async () => {
    const h = harness();
    const result = await h.run();
    expect(h.calls.build[0]?.variant).toBe(null);
    expect(h.calls.resolveCached[0]).toEqual(['android', CACHE_KEY]);
    assert(result.facts);
    expect(result.facts.variant).toBe(null);
  });

  const FLAVORED_BUILD_GRADLE = `android {
    productFlavors {
        production { applicationId "io.tlon.groups" }
        preview { applicationId "io.tlon.groups.preview" }
    }
}
`;

  const declareFlavors = (text = FLAVORED_BUILD_GRADLE) =>
    writeFileSync(join(root, 'android', 'app', 'build.gradle'), text);

  test('declared flavors with no variant selected are refused before any device or build work', async () => {
    declareFlavors();
    const h = harness({ ensureDevice: never('the device'), build: never('the build') });
    const result = await h.run();

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('STIM_BAD_ARG');
    expect(result.error?.message).toMatch(/2 product flavors/);
    expect(result.error?.remedy).toMatch(/productionDebug, previewDebug/);
    expect(h.calls.ensureDevice).toEqual([]);
    expect(h.calls.fingerprint).toEqual([]);
    expect(h.calls.build).toEqual([]);
  });

  test('a selected variant says which flavor to build, so the flavored project builds', async () => {
    declareFlavors();
    const h = harness({ variant: 'productionDebug' });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(h.calls.build[0]?.variant).toBe('productionDebug');
  });

  test('a flavor declaration Stim cannot read builds, and the post-build refusal still applies', async () => {
    declareFlavors(`android {
    namespace "com.example.app"
    productFlavors {
        flavorNames.each { name ->
            create(name) { }
        }
    }
}
`);
    const h = harness();
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(h.calls.build.length).toBe(1);
  });

  test("a variant reaches the provider's runOptions, so a flavored resolve is never answered with plain debug", async () => {
    writeConfigSetting({ scope: 'workspace', projectPath: root }, 'android.variant', 'productionDebug');
    const h = harness({
      loadProvider: async () => ({ provider: { easCli: '/fixture/eas' }, name: 'eas' }),
      resolveRemoteBuild: async (args: RemoteBuildArgs = {}) => {
        h.calls.resolveRemoteBuild.push(args);
        return null;
      },
    });
    await h.run();
    expect(h.calls.resolveRemoteBuild[0]?.runOptions).toEqual({ variant: 'productionDebug' });
    expect(h.calls.uploadRemoteBuild[0]?.runOptions).toEqual({ variant: 'productionDebug' });
  });
});

describe('the applicationId comes from the built APK', () => {
  test('an acquisition exception joins its background fingerprint before returning', async () => {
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
    const h = harness({
      fingerprintForBuild: async () => ({
        fingerprint: androidFingerprint(FINGERPRINT, { from: 'index' }),
        check: { join: async () => ({ status: 'confirmed' }), settle: async () => ({ status: 'confirmed' }), cancel },
      }),
      build: async () => {
        throw failure;
      },
    });
    let returned = false;
    const pending = h
      .run()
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

  test('an indexed fingerprint whose background check disagrees warns at the end of the run', async () => {
    const consulted: (boolean | undefined)[] = [];
    const h = harness({
      resolveCached: () => '/cache/app-debug.apk',
      fingerprintForBuild: async (_root: string, _target: FingerprintTarget, { consult }: { consult?: boolean }) => {
        consulted.push(consult);
        return {
          fingerprint: androidFingerprint(FINGERPRINT, { from: 'index' }),
          check: {
            join: async () => ({ status: 'disagreed', recorded: FINGERPRINT, current: 'ffee0011' }),
            settle: async () => ({ status: 'disagreed', recorded: FINGERPRINT, current: 'ffee0011' }),
            cancel: async () => {},
          },
        };
      },
    });
    expect((await h.run()).ok).toBe(true);
    expect(consulted).toEqual([true]);
    expect(h.calls.fingerprint).toEqual([]);
    expect(h.stderr.join('\n')).toMatch(/no longer matches the tree \(ffee0011\)/);
    const records = parseNdjsonText(readFileSync(join(workspaceLogsDir(root), 'build-android.ndjson'), 'utf-8'));
    expect(records.find((record) => record.event === 'fingerprint_index_disagreement')).toMatchObject({
      current: 'ffee0011',
    });
  });

  test('the APK is authoritative when it answers, even when project detection disagrees', async () => {
    const h = harness({ readApkPackage: () => 'io.tlon.groups' });
    const result = await h.run();

    expect(result.ok).toBe(true);
    expect(h.calls.launch[0]?.packageName).toBe('io.tlon.groups');
    assert(result.facts);
    expect(result.facts.bundleId).toBe('io.tlon.groups');
    expect(h.stdout[0]).toMatch(/io\.tlon\.groups/);
    expect(h.stderr.join('\n')).toMatch(/io\.tlon\.groups \(from the APK; project files say com\.example\.app\)/);
  });

  test('a hit takes the package stored on its cache entry instead of reading the cached APK', async () => {
    const h = harness({
      resolveCached: () => '/cache/app-debug.apk',
      storedAppId: (platform: string, key: string) =>
        platform === 'android' && key.startsWith(FINGERPRINT) ? 'io.tlon.groups' : null,
    });
    const result = await h.run();

    expect(result.ok).toBe(true);
    expect(h.calls.readApkPackage).toEqual([]);
    expect(h.calls.install[0]?.packageName).toBe('io.tlon.groups');
    expect(h.calls.launch[0]?.packageName).toBe('io.tlon.groups');
  });

  test('a project with no iOS bundle id keeps the one an iOS run recorded', async () => {
    upsertProject(root, { bundleId: 'com.example.ios' });
    expect((await harness().run()).ok).toBe(true);
    expect(getProject(root)?.bundleId).toBe('com.example.ios');
  });

  test('an unreadable APK falls back to project detection', async () => {
    const h = harness();
    const result = await h.run();
    expect(h.calls.readApkPackage.length).toBe(1);
    expect(h.calls.install[0]?.packageName).toBe('com.example.app');
    expect(h.calls.launch[0]?.packageName).toBe('com.example.app');
    assert(result.facts);
    expect(result.facts.bundleId).toBe('com.example.app');
  });

  describe('a project applicationId that is not a literal package name', () => {
    beforeEach(() => {
      writeFileSync(
        join(root, 'android', 'app', 'build.gradle'),
        'android {\n  defaultConfig {\n    applicationId "${appId}"\n  }\n}\n',
      );
    });

    test('is refused with the file named when the APK package cannot be read either', async () => {
      const h = harness();
      const result = await h.run();
      expect(result.ok).toBe(false);
      expect(result.error?.message).toMatch(/Invalid Android package "\$\{appId\}" in .*build\.gradle/);
      expect(h.calls.install.length).toBe(0);
      expect(h.calls.launch.length).toBe(0);
    });

    test('is ignored when the built APK names the package', async () => {
      const h = harness({ readApkPackage: () => 'io.tlon.groups' });
      const result = await h.run();
      expect(result.ok).toBe(true);
      expect(h.calls.launch[0]?.packageName).toBe('io.tlon.groups');
    });
  });

  test('the install gets the APK applicationId, not the project namespace', async () => {
    const h = harness({ readApkPackage: () => 'io.tlon.groups' });
    const result = await h.run();

    expect(result.ok).toBe(true);
    expect(h.calls.install[0]?.packageName).toBe('io.tlon.groups');
  });

  test('a release run hands the uninstall-and-retry the APK applicationId', async () => {
    const h = harness({ variant: 'productionRelease', readApkPackage: () => 'io.tlon.groups' });
    await h.run();

    expect(h.calls.install[0]).toMatchObject({ packageName: 'io.tlon.groups', allowUninstall: true });
  });

  test('a downgrade conflict names the APK applicationId in the uninstall it suggests', async () => {
    const h = harness({
      readApkPackage: () => 'io.tlon.groups',
      install: (args: InstallArgs = {}) => {
        h.calls.install.push(args);
        return {
          failed: true,
          code: 'STIM_INSTALL_FAILED',
          reason: 'adb install failed for app.apk: INSTALL_FAILED_VERSION_DOWNGRADE',
        };
      },
    });
    const result = await h.run();

    expect(result.ok).toBe(false);
    expect(result.error?.remedy).toContain('adb -s emulator-5584 uninstall io.tlon.groups');
    expect(result.error?.remedy).not.toContain('com.example.app');
  });
});

const devServerStarted = (port = 8082, alreadyRunning = false) => ({
  ok: true as const,
  facts: { port, supervisorPid: 4242, mode: 'bare-inproc', logsDir: '/logs', alreadyRunning },
  waited: '(2.0s)',
});

describe('metro is verified before any build work', () => {
  afterEach(() => vi.unstubAllEnvs());

  test.each(['25062', '80'])('pin %s bypasses the healthy old port and surfaces the start refusal', async (pin) => {
    vi.stubEnv('STIM_METRO_PORT', pin);
    const start = vi.fn<typeof import('../commands/start.ts').startDevServer>(async () => ({
      ok: false as const,
      error: { code: 'STIM_BAD_ARG', message: 'The old dev server is running.', remedy: 'Run `stim stop`.' },
      lines: [],
    }));
    const h = harness({ startServer: start });
    const result = await h.run();
    expect(start).toHaveBeenCalledOnce();
    expect(result.error?.code).toBe('STIM_BAD_ARG');
    expect(h.calls.metro).toEqual([]);
    expect(h.calls.build).toEqual([]);
  });

  test.each([true, false])(
    '--no-metro-check wires the pin without changing a reservation (recorded: %s)',
    async (recorded) => {
      if (!recorded) upsertProject(root, { metroPort: null });
      vi.stubEnv('STIM_METRO_PORT', '25062');
      const h = harness({ metroCheck: false, startServer: never('the dev server start') });
      const result = await h.run();
      expect(result.ok).toBe(true);
      expect(h.calls.launch[0]?.metroPort).toBe(25062);
      expect(h.calls.metro).toEqual([]);
      expect(getProject(root)?.metroPort).toBe(recorded ? 8082 : null);
    },
  );

  test('--no-metro-check refuses an invalid pin before building', async () => {
    vi.stubEnv('STIM_METRO_PORT', '80');
    const h = harness({ metroCheck: false });
    const result = await h.run();
    expect(result.error).toMatchObject({ code: 'STIM_BAD_ARG', remedy: SETTING_SHAPE_REMEDY });
    expect(h.calls.build).toEqual([]);
  });

  test('a dead port starts the dev server through the start path, then builds against it', async () => {
    const starts: { root: string; remote?: boolean }[] = [];
    const h = harness({
      json: true,
      resolveMetro: async () => ({ missing: true }),
      startServer: async (args: { root: string; remote?: boolean }) => {
        starts.push(args);
        return devServerStarted();
      },
    });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(starts).toEqual([expect.objectContaining({ root, remote: false })]);
    expect(h.calls.launch[0]?.metroPort).toBe(8082);
    expect(JSON.parse(h.stdout[0] ?? '{}').devServer).toEqual({ started: true, reason: 'not running' });
  });

  test('the app is wired to the port the start reserved when a foreign process held the old one', async () => {
    const h = harness({
      resolveMetro: async () => ({ notOurs: 'pid 900 runs from /elsewhere', kind: 'foreign-cwd' }),
      startServer: async () => devServerStarted(8090),
    });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(h.calls.launch[0]?.metroPort).toBe(8090);
  });

  test('a failed start refuses with its cause before any build work', async () => {
    const h = harness({
      resolveMetro: async () => ({ missing: true }),
      startServer: async () => ({
        ok: false as const,
        error: { code: 'STIM_SUPERVISOR_EXITED', message: 'The supervisor exited (code 1).', remedy: 'Fix it.' },
        lines: ['metro: SyntaxError in metro.config.js'],
      }),
      fingerprint: never('the fingerprint'),
      build: never('the build'),
    });
    const result = await h.run();
    assert(result.error);
    expect(result.error).toEqual({
      code: 'STIM_SUPERVISOR_EXITED',
      message: "Could not start this workspace's dev server: The supervisor exited (code 1).",
      remedy: 'Fix it.',
    });
    expect(h.stderr.join('\n')).toContain('metro: SyntaxError in metro.config.js');
    expect(existsSync(workspaceStateFile(root))).toBe(false);
  });

  test('a low-disk refusal from automatic Metro startup is recorded as one Android refusal', async () => {
    const h = harness({
      resolveMetro: async () => ({ missing: true }),
      startServer: async () => ({
        ok: false as const,
        error: { code: 'STIM_LOW_DISK', message: 'Stim home is below the disk floor.', remedy: 'Free disk space.' },
        lines: [],
      }),
    });
    expect((await h.run()).error?.code).toBe('STIM_LOW_DISK');
    expect(
      readFileSync(join(home, 'logs', 'low-disk.ndjson'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
    ).toEqual([
      {
        event: 'low_disk_refused',
        command: 'android',
        code: 'STIM_LOW_DISK',
        ts: expect.any(Number),
        runId: expect.any(String),
      },
    ]);
  });

  test('a remote run starts the dev server for the remote device', async () => {
    const starts: { remote?: boolean }[] = [];
    const h = harness({
      remoteDevice: 'eas',
      resolveMetro: async () => ({ missing: true }),
      startServer: async (args: { root: string; remote?: boolean }) => {
        starts.push(args);
        return devServerStarted();
      },
      resolveRemoteDeviceContext: async () => ({
        ctx: {
          root,
          label: 'app',
          sessionName: 'stim-app-abc123',
          backend: 'eas',
          easBin: '/bin/eas',
          agentDeviceBin: '/bin/agent-device',
        },
      }),
      ensureMetroReachable: async () => ({ failed: 'stop here', remedy: 'none' }),
    });
    await h.run();
    expect(starts).toEqual([expect.objectContaining({ remote: true })]);
  });

  test('--no-metro-check proceeds without probing anything on a new emulator', async () => {
    const h = harness({
      metroCheck: false,
      resolveMetro: never('the metro probe'),
      startServer: never('the dev server start'),
      ensureDevice: async () => ({ avdName: 'stim-app-412', consolePort: 5584, owned: true, created: true }),
    });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(labelled(h.stderr, 'metro')[0]).toMatch(/not checked/);
    expect(h.calls.launch[0]?.metroPort).toBe(8082);
    expect(h.calls.verify).toEqual([]);
    expect(h.stderr.join('\n')).not.toContain('60s for bundle load');
    expect(h.stdout[0]).toContain(phaseLine('metro', 'check skipped on port 8082'));
  });

  test('in --json mode a refusal is the error contract, on stdout, alone', async () => {
    const h = harness({ json: true, resolveMetro: async () => ({ missing: true }), build: never('the build') });
    await h.run();
    expect(h.stdout.length).toBe(1);
    const stdout0 = h.stdout[0];
    assert(stdout0);
    const payload = JSON.parse(stdout0);
    expect(payload.code).toBe('STIM_METRO_TIMEOUT');
    expect(payload.message && payload.remedy).toBeTruthy();
  });
});

describe('the other refusals', () => {
  test('a directory that depends on neither react-native nor expo is refused before any workspace state', async () => {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'monorepo', devDependencies: { vitest: '5' } }));
    const h = harness({ ensureDevice: never('the device'), build: never('the build') });
    const result = await h.run();
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('STIM_NO_PROJECT');
    expect(result.error?.message).toContain(join(root, 'package.json'));
    expect(result.error?.message).toMatch(/neither react-native nor expo/);
    expect(result.error?.remedy).toBeTruthy();
    expect(h.calls.ensureStorage).toEqual([]);
    expect(h.stdout).toEqual([]);
  });

  test('a package.json that does not parse is refused as unreadable, not as a missing app dependency', async () => {
    writeFileSync(join(root, 'package.json'), '{ "name": "app", "dependencies": { "react-native": "0.81.0"');
    const h = harness({ ensureDevice: never('the device'), build: never('the build') });
    const result = await h.run();
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('STIM_NO_PROJECT');
    expect(result.error?.message).toContain(join(root, 'package.json'));
    expect(result.error?.message).toMatch(/is not valid JSON/);
    expect(result.error?.message).not.toMatch(/neither react-native nor expo/);
    expect(result.error?.remedy).toMatch(/Fix the JSON/);
    expect(h.calls.ensureStorage).toEqual([]);
    expect(h.stdout).toEqual([]);
  });

  test('an uncertain fingerprint builds without looking up or storing a cached artifact, and prints the evaluator stderr', async () => {
    const h = harness({
      fingerprint: async () => ({ uncertain: 'fixture', stderrTail: ['FUZZ_REQUIRED_KEY is not set'] }),
      resolveCached: never('the cache lookup'),
      storeCached: never('the cache store'),
    });
    expect((await h.run()).ok).toBe(true);
    expect(h.calls.build).toHaveLength(1);
    expect(h.stderr.join('\n')).toMatch(/unavailable: fixture\n.*FUZZ_REQUIRED_KEY is not set/);
  });

  test('a fingerprint error is reported and the build continues uncached', async () => {
    const h = harness({
      fingerprint: async () => {
        throw new Error('bad app.json');
      },
      resolveCached: never('the cache lookup'),
      storeCached: never('the cache store'),
    });
    expect((await h.run()).ok).toBe(true);
    expect(h.stderr.join('\n')).toMatch(/bad app\.json/);
  });

  async function errorRecords() {
    const logDir = await openLogDir(workspaceLogsDir(root));
    try {
      return await logDir.query({ errorsOnly: true, sources: ['build'] });
    } finally {
      await logDir.close();
    }
  }

  function phaseProgress() {
    let phase: string | null = null;
    return {
      step: (next: string) => (phase = next),
      phase: () => phase,
      miss: () => {},
      hit: () => {},
      output: () => {},
      deviceSetup: () => {},
      deviceSetupKnown: () => undefined,
      cacheEntry: () => {},
      activity: () => {},
      waitingOn: () => {},
      estimate: () => {},
      durations: () => ({}),
      clear: () => {},
    };
  }

  test('a device that cannot be booted refuses with STIM_NO_DEVICE, after the build', async () => {
    const h = harness({
      progress: phaseProgress(),
      ensureDeviceBooted: async () => ({ failed: true, reason: 'AVD stim-app-412 no longer exists.' }),
      install: never('the install'),
    });
    const result = await h.run();
    assert(result.error);
    expect(result.error.code).toBe(NO_DEVICE);
    expect(result.error.message).toMatch(/no longer exists/);
    const state = readWorkspaceState(root);
    expect(readLastBuilds(state).android).toMatchObject({ status: 'failed', errorCode: NO_DEVICE });
    expect(readBuildHistory(state).android?.[0]).toMatchObject({ result: 'failed', errorCode: NO_DEVICE });
    expect(await errorRecords()).toMatchObject([{ level: 'error', code: NO_DEVICE, phase: 'device' }]);
  });

  test('a build that completes and then throws is recorded as failed with the error code', async () => {
    const h = harness({
      progress: phaseProgress(),
      install: () => {
        throw Object.assign(new Error('fixture install crash'), { code: 'STIM_FIXTURE_CRASH' });
      },
    });
    await expect(h.run()).rejects.toThrow('fixture install crash');
    const state = readWorkspaceState(root);
    expect(readLastBuilds(state).android).toMatchObject({ status: 'failed', errorCode: 'STIM_FIXTURE_CRASH' });
    expect(readBuildHistory(state).android?.[0]).toMatchObject({ result: 'failed', errorCode: 'STIM_FIXTURE_CRASH' });
    expect(await errorRecords()).toMatchObject([{ level: 'error', code: 'STIM_FIXTURE_CRASH', phase: 'install' }]);
  });

  const DISK_FATAL =
    'FATAL | Not enough space to create userdata partition. Available: 6341.54 MB at /Users/j/.android/avd, need 7372.80 MB';

  function writeEmulatorLog(lines: string[]) {
    mkdirSync(workspaceLogsDir(root), { recursive: true });
    writeFileSync(emulatorLogFile(root), `${lines.join('\n')}\n`);
  }

  test("a boot failure lifts the emulator's own FATAL line into the diagnostic", async () => {
    writeEmulatorLog(['INFO    | Android emulator version 35.2.10.0', DISK_FATAL]);
    const h = harness({
      ensureDeviceBooted: async () => ({
        failed: true,
        reason: 'The emulator process for emulator-5584 exited before the device finished booting.',
      }),
      install: never('the install'),
    });
    const result = await h.run();
    assert(result.error);
    expect(result.error.code).toBe(NO_DEVICE);
    expect(result.error.message).toMatch(/Not enough space to create userdata partition/);
    expect(result.error.remedy).toMatch(/Free disk space/);
    expect(result.error.remedy).toMatch(/~\/.android\/avd/);
    expect(result.error.remedy).not.toMatch(/JAVA_HOME|stim status/);
    expect(h.stderr.some((l) => l.includes(emulatorLogFile(root)))).toBeTruthy();
  });

  test('an ensureDevice throw is diagnosed from emulator.log too', async () => {
    writeEmulatorLog(["PANIC: Missing emulator engine program for 'arm64' CPU."]);
    const h = harness({
      ensureDevice: async () => {
        throw new Error('Emulator emulator-5554 did not finish booting within 120s.');
      },
      build: never('the build'),
    });
    const result = await h.run();
    assert(result.error);
    expect(result.error.code).toBe(NO_DEVICE);
    expect(result.error.message).toMatch(/Missing emulator engine program/);
    expect(result.error.remedy).not.toMatch(/JAVA_HOME/);
  });

  test('AVD claim refusal preserves its claim remedy instead of reporting an SDK problem', async () => {
    const claim = join(home, 'avd-locks', 'stim-app.lock', 'exclusive', 'creator.claim');
    const h = harness({
      ensureDevice: async () => {
        throw new ClaimRefusedError({
          claimPath: claim,
          root: join(home, 'avd-locks', 'stim-app.lock'),
          reason: 'the creator was killed before recording its child identity',
          label: 'AVD stim-app',
        });
      },
      build: never('the build'),
    });
    const result = await h.run();
    expect(result.error?.code).toBe('STIM_CLAIM_REFUSED');
    expect(String(result.error?.remedy)).toContain(claimRemoveCommand(claim));
    expect(result.error?.remedy).not.toMatch(/JAVA_HOME|sdkmanager/);
  });

  test.each(['prepare', 'boot'] as const)('preserves the pressure remedy from %s in STIM_NO_DEVICE', async (stage) => {
    const reason = 'Emulator emulator-5554 did not finish booting within 360s.';
    const remedy =
      'macOS reports warning host memory pressure. Stop an unneeded device with `stim stop` only in a workspace you own, then run `stim android` again.';
    const h = harness(
      stage === 'prepare'
        ? {
            ensureDevice: async () => {
              throw new AvdBootError(reason, remedy);
            },
            build: never('the build'),
          }
        : {
            ensureDeviceBooted: async () => ({ failed: true, reason, remedy }),
            install: never('the install'),
          },
    );
    const result = await h.run();
    assert(result.error);
    expect(result.error.code).toBe(NO_DEVICE);
    expect(result.error.remedy).toBe(remedy);
  });

  test('an ENOSPC ensureDevice throw uses the disk-space remedy without an emulator log', async () => {
    const h = harness({
      ensureDevice: async () => {
        throw new Error('ENOSPC: no space left on device, write');
      },
      build: never('the build'),
    });
    const result = await h.run();
    assert(result.error);
    expect(result.error.code).toBe(NO_DEVICE);
    expect(result.error.message).toMatch(/ENOSPC/);
    expect(result.error.remedy).toMatch(/~\/.android\/avd/);
    expect(result.error.remedy).not.toMatch(/JAVA_HOME|ANDROID_HOME|sdkmanager/);
  });

  test('an unregistered AVD collision reports GC recovery even when an earlier boot left a fatal log', async () => {
    writeEmulatorLog([DISK_FATAL]);
    const h = harness({
      ensureDevice: async () => {
        throw new AvdRecoveryError(
          'AVD stim-app already exists on disk but is not listed by the emulator.',
          'Run `npx stim gc` to inspect orphaned owned AVDs, then `npx stim gc --delete` to reclaim those safe to delete.',
        );
      },
      build: never('the build'),
    });
    const result = await h.run();
    assert(result.error);
    expect(result.error.code).toBe(NO_DEVICE);
    expect(result.error.message).toMatch(/AVD stim-app.*not listed/);
    expect(result.error.message).not.toContain(DISK_FATAL);
    expect(result.error.remedy).toContain('npx stim gc');
    expect(result.error.remedy).not.toMatch(/JAVA_HOME|ANDROID_HOME|sdkmanager|rm -rf/);
  });

  test('a pre-boot recovery refusal keeps its current diagnostic over an earlier fatal boot log', async () => {
    writeEmulatorLog([DISK_FATAL]);
    const message = 'Could not recover owned AVD stim-app: still has a live emulator process (1234).';
    const remedy = 'Inspect `npx stim status` and `adb devices`, then retry when the other run finishes.';
    const h = harness({
      ensureDevice: async () => {
        throw new AvdRecoveryError(message, remedy);
      },
      build: never('the build'),
    });
    const result = await h.run();
    assert(result.error);
    expect(result.error.code).toBe(NO_DEVICE);
    expect(result.error.message).toContain(message);
    expect(result.error.message).not.toContain(DISK_FATAL);
    expect(result.error.remedy).toBe(remedy);
  });

  test('the generic remedy stands when emulator.log has no severity markers', async () => {
    writeEmulatorLog(['INFO    | Android emulator version 35.2.10.0', 'WARNING | System image is out of date']);
    const h = harness({
      ensureDeviceBooted: async () => ({ failed: true, reason: 'AVD stim-app-412 no longer exists.' }),
      install: never('the install'),
    });
    const result = await h.run();
    assert(result.error);
    expect(result.error.message).toBe('AVD stim-app-412 no longer exists.');
    expect(result.error.remedy).toMatch(/stim status/);
    expect(h.stderr.some((l) => l.includes(emulatorLogFile(root)))).toBeTruthy();
  });

  test('the emulator log path is threaded into both device seams', async () => {
    const h = harness({});
    await h.run();
    const ensured = h.calls.ensureDevice[0] as { logFile?: string };
    const booted = h.calls.booted[0] as { logFile?: string };
    expect(ensured.logFile).toBe(emulatorLogFile(root));
    expect(booted.logFile).toBe(emulatorLogFile(root));
  });

  test('a prebuild failure carries its own code and transcript tail', async () => {
    const h = harness({
      planPrebuildFor: () => 'generate',
      prebuild: async () => ({
        failed: true,
        code: PREBUILD_ERROR,
        reason: 'expo prebuild failed (exit code 1).',
        remedy: 'Run npm install.',
        lastLines: ['boom'],
      }),
      build: never('the build'),
    });
    const result = await h.run();
    assert(result.error);
    expect(result.error.code).toBe(PREBUILD_ERROR);
    expect(h.stderr.some((l) => /boom/.test(l))).toBeTruthy();
    expect(readState().lastBuild.status).toBe('failed');
    expect(readState().lastBuild.errorCode).toBe(PREBUILD_ERROR);
  });

  test.each([
    [
      'a gitignored CNG android/ generated from another fingerprint is regenerated clean',
      true,
      /android\/ not generated from this fingerprint -> regenerated clean/,
    ],
    [
      'an untracked CNG android/ git does not ignore is updated in place',
      false,
      /android\/ not generated from this fingerprint -> updated in place/,
    ],
  ])('%s', async (_name, ignored, line) => {
    execFileSync('git', ['init', '-q', root]);
    if (ignored) writeFileSync(join(root, '.gitignore'), '/android\n');
    mkdirSync(join(root, 'android'), { recursive: true });
    recordPrebuild(root, 'android', 'older-fingerprint');
    let options: unknown;
    let recordDuringPrebuild: unknown = 'unread';
    const h = harness({
      planPrebuildFor: () => 'regenerate',
      prebuild: async (_root: string, _platform: string, _writer: unknown, opts: unknown) => {
        options = opts;
        const prebuild = readWorkspaceState(root)?.prebuild;
        recordDuringPrebuild =
          prebuild && typeof prebuild === 'object' && 'android' in prebuild ? prebuild.android : undefined;
        return { ok: true, durationMs: 0 };
      },
    });
    await h.run();
    expect(options).toMatchObject({ clean: ignored, keepLocal: true });
    expect(recordDuringPrebuild).toEqual(null);
    expect(h.stderr.join('\n')).toMatch(line);
  });

  test.each([false, true])('an install failure preserves completed cache statistics (json: %s)', async (json) => {
    const h = harness({
      json,
      install: () => ({
        failed: true,
        code: 'STIM_INSTALL_FAILED',
        reason: 'adb install failed: INSTALL_FAILED_INSUFFICIENT_STORAGE',
      }),
      launch: never('the launch'),
    });
    const result = await h.run();
    assert(result.error);
    expect(result.error.code).toBe('STIM_INSTALL_FAILED');
    expect(result.error.remedy).toMatch(/emulator-5584/);
    expect(readState().lastBuild.errorCode).toBe('STIM_INSTALL_FAILED');
    expect(h.stderr).toContain(phaseLine('cache', 'compilation cache 176 hits / 204 misses (46.3%)'));
    expect(h.stdout).toHaveLength(json ? 1 : 0);
    expect(json ? JSON.parse(h.stdout[0]!).ccache : undefined).toEqual(
      json ? { status: 'reported', hits: 176, misses: 204, hitRatePercent: 46.3 } : undefined,
    );
  });

  test.each([
    [
      'adb: device still authorizing',
      /still authorizing.*adb -s emulator-5584 get-state/,
      /Unlock the device|USB debugging/,
    ],
    ['adb: device offline', /offline in adb.*adb -s emulator-5584 get-state.*stim stop/, /Reconnect the device/],
  ])(
    'an install failure from %s names the adb state in its remedy instead of APK room',
    async (reason, expected, forbidden) => {
      const h = harness({
        install: () => ({ failed: true, code: 'STIM_INSTALL_FAILED', reason: `adb install failed: ${reason}` }),
        launch: never('the launch'),
      });
      const result = await h.run();
      assert(result.error);
      expect(result.error.code).toBe('STIM_INSTALL_FAILED');
      expect(result.error.remedy).toMatch(expected);
      expect(result.error.remedy).not.toMatch(/room for the APK/);
      expect(result.error.remedy).not.toMatch(forbidden);
    },
  );

  test('a launch failure preserves cache statistics already printed before install', async () => {
    const h = harness({
      json: true,
      install: () => {
        expect(h.stderr).toContain(phaseLine('cache', 'compilation cache 176 hits / 204 misses (46.3%)'));
        return { ok: true };
      },
      launch: () => ({ failed: true, code: 'STIM_LAUNCH_FAILED', reason: 'am start failed' }),
    });
    const result = await h.run();
    assert(result.error);
    expect(result.error.code).toBe('STIM_LAUNCH_FAILED');
    expect(readState().lastBuild.status).toBe('failed');
    expect(h.stdout).toHaveLength(1);
    expect(JSON.parse(h.stdout[0]!)).toMatchObject({
      code: 'STIM_LAUNCH_FAILED',
      ccache: { status: 'reported', hits: 176, misses: 204, hitRatePercent: 46.3 },
    });
  });
});

describe('a failed build', () => {
  const failingBuild = async () =>
    makeAndroidBuildFailure({
      code: BUILD_ERROR,
      reason: '`./gradlew assembleDebug` failed (exit code 1).',
      diagnostics: [
        { message: 'Task :app:compileDebugKotlin FAILED' },
        {
          file: '/p/android/app/src/main/java/com/app/MainActivity.kt',
          line: 23,
          column: 9,
          message: "Unresolved reference 'Foo'.",
        },
      ],
      truncated: 3,
      lastLines: ['> Task :app:compileDebugKotlin FAILED', 'BUILD FAILED in 2m41s'],
      durationMs: 161000,
    });

  test('prints the extracted diagnostic and the log path, never the transcript', async () => {
    const ccache = { status: 'reported' as const, hits: 176, misses: 204, hitRatePercent: 46.3 };
    const h = harness({
      json: true,
      build: async () => ({ ...(await failingBuild()), ccache }),
      install: never('the install'),
    });
    const result = await h.run();

    expect(result.ok).toBe(false);
    assert(result.error);
    expect(result.error.code).toBe(BUILD_ERROR);
    expect(h.stdout).toHaveLength(1);
    expect(JSON.parse(h.stdout[0]!).ccache).toEqual(ccache);
    expect(h.stderr).toContain(phaseLine('cache', 'compilation cache 176 hits / 204 misses (46.3%)'));
    expect(labelled(h.stderr, 'build')[0]).toMatch(/compiling debug with Gradle/);
    expect(labelled(h.stderr, 'build')[1]).toMatch(/FAILED after 2m41s/);
    const errors = labelled(h.stderr, 'error');
    expect(errors.some((l) => /MainActivity\.kt:23:9: Unresolved reference 'Foo'\./.test(l))).toBeTruthy();
    expect(errors.some((l) => /and 3 more diagnostic/.test(l))).toBeTruthy();
    expect(labelled(h.stderr, 'log')[0]).toBe(
      phaseLine('log', join(workspaceLogsDir(root), 'build-android.ndjson.failed')),
    );
  });

  test('falls back to the last transcript lines when nothing could be extracted', async () => {
    const h = harness({
      build: async () => ({ ...(await failingBuild()), diagnostics: [], truncated: 0 }),
      install: never('the install'),
    });
    await h.run();
    expect(h.stderr.some((l) => /BUILD FAILED in 2m41s/.test(l))).toBeTruthy();
    expect(labelled(h.stderr, 'log')[0]).toMatch(/build-android\.ndjson/);
  });

  test('writes the diagnostics into the build log as level error', async () => {
    const h = harness({ build: failingBuild, install: never('the install') });
    await h.run();
    const records = parseNdjsonText(readFileSync(join(workspaceLogsDir(root), 'build-android.ndjson'), 'utf-8'));
    const errors = records.filter((r) => r.level === 'error');
    expect(errors.length).toBe(2);
    expect(errors[0]?.src).toBe('build');
    expect(errors[1]?.msg).toMatch(/MainActivity\.kt:23:9/);
  });

  test('records lastBuild as failed, with the code and what it knew', async () => {
    const h = harness({ build: failingBuild, install: never('the install') });
    await h.run();
    const { lastBuild } = readState();
    expect(lastBuild.status).toBe('failed');
    expect(lastBuild.errorCode).toBe(BUILD_ERROR);
    expect(lastBuild.diagnostics).toEqual([
      {
        file: '/p/android/app/src/main/java/com/app/MainActivity.kt',
        line: 23,
        column: 9,
        message: "Unresolved reference 'Foo'.",
      },
      { file: null, line: null, column: null, message: 'Task :app:compileDebugKotlin FAILED' },
    ]);
    expect(lastBuild.platform).toBe('android');
    expect(lastBuild.fingerprint).toBe(FINGERPRINT);
    expect(lastBuild.cacheKey).toBe(CACHE_KEY);
    expect(lastBuild.cacheHit).toBe(false);
    expect(lastBuild.appPath).toBe(null);
    expect(typeof lastBuild.startedAt === 'string').toBeTruthy();
  });
});

describe('the remote cache', () => {
  const provider = (name = 'eas') => ({ provider: { easCli: '/fixture/eas' }, name });

  test('a LOCAL hit never consults the provider at all', async () => {
    const h = harness({ resolveCached: () => '/cache/app-debug.apk', build: never('the build') });
    await h.run();
    expect(h.calls.loadProvider.length).toBe(0);
    expect(h.calls.resolveRemoteBuild.length).toBe(0);
  });

  test('an Expo project with no provider configured builds exactly as before', async () => {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        name: 'app',
        scripts: { ios: 'expo run:ios' },
        dependencies: { expo: '54.0.0' },
      }),
    );
    writeFileSync(join(root, 'app.json'), JSON.stringify({ expo: { name: 'app' } }));
    const h = harness();
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(h.calls.resolveRemoteBuild.length).toBe(0);
    expect(h.calls.uploadRemoteBuild.length).toBe(0);
    expect(labelled(h.stderr, 'cache')).toEqual([
      phaseLine('cache', 'miss: no earlier build of this project in the cache to compare with'),
      phaseLine('cache', 'compilation cache 176 hits / 204 misses (46.3%)'),
    ]);
  });

  test('a remote HIT is stored into the local cache and installed, without building', async () => {
    const downloaded = '/tmp/eas-download/app-debug.apk';
    const stored = join(home, 'build-cache', 'android', CACHE_KEY, 'app-debug.apk');
    const h = harness({
      loadProvider: async () => provider(),
      resolveRemoteBuild: async () => ({ appPath: downloaded }),
      storeCached: (platform: string, key: string, path: string, opts: unknown) => {
        h_calls.push([platform, key, path, opts]);
        return stored;
      },
      build: never('the build'),
      prebuild: never('prebuild'),
    });
    const h_calls: unknown[][] = [];
    const result = await h.run();

    expect(result.ok).toBe(true);
    expect(h_calls[0]?.slice(0, 3)).toEqual(['android', CACHE_KEY, downloaded]);
    expect(h.calls.install[0]?.apkPath).toBe(stored);
    assert(result.facts);
    expect(result.facts.cacheHit).toBe('remote');
    expect(labelled(h.stderr, 'cache')[0]).toMatch(/remote hit \(eas\) -> stored locally/);
    expect(readState().lastBuild.cacheHit).toBe('remote');
  });

  test("the provider is asked with this workspace's fingerprint and platform", async () => {
    const h = harness({ loadProvider: async () => provider('./p.cjs') });
    await h.run();
    expect(h.calls.resolveRemoteBuild[0]?.platform).toBe('android');
    expect(h.calls.resolveRemoteBuild[0]?.fingerprintHash).toBe(FINGERPRINT);
    expect(h.calls.resolveRemoteBuild[0]?.projectRoot).toBe(root);
  });

  test('a remote MISS builds, stores locally, and uploads the result', async () => {
    const h = harness({ loadProvider: async () => provider() });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(h.calls.build.length).toBe(1);
    expect(h.calls.storeCached.length).toBe(1);
    expect(h.calls.uploadRemoteBuild[0]?.buildPath).toBe(h.calls.storeCached[0]?.[2]);
    expect(h.calls.uploadRemoteBuild[0]?.fingerprintHash).toBe(FINGERPRINT);
    expect(labelled(h.stderr, 'cache').at(-1)).toMatch(/uploaded \(eas\)/);
  });

  test('an install failure waits for its EAS upload to settle before returning', async () => {
    let settleUpload: (value: { failed: string }) => void = () => {};
    const upload = new Promise<{ failed: string }>((resolve) => {
      settleUpload = resolve;
    });
    let markInstalled: () => void = () => {};
    const installed = new Promise<void>((resolve) => {
      markInstalled = resolve;
    });
    let installationStarted = false;
    const h = harness({
      loadProvider: async () => ({
        provider: { easCli: '/fixture/eas' },
        name: 'EAS',
      }),
      uploadRemoteBuild: () => upload,
      install: () => {
        installationStarted = true;
        markInstalled();
        return { failed: true, reason: 'fixture install refused' };
      },
    });
    let returned = false;
    const pending = h.run().finally(() => {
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
    expect((await pending).ok).toBe(false);
    expect(installationStarted).toBe(true);
  });

  test('a provider that THROWS degrades to a local-only run with a note', async () => {
    const h = harness({
      loadProvider: async () => provider(),
      resolveRemoteBuild: async () => ({ failed: 'EAS session expired' }),
    });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(h.calls.build.length).toBe(1);
    expect(labelled(h.stderr, 'cache')[0]).toMatch(/EAS session expired.*building instead/);
  });

  test('a provider that TIMES OUT does not stall the loop, and the run reports the abandoned work instead of exiting', async () => {
    const exits: Array<string | number | null | undefined> = [];
    const originalExit = process.exit;
    process.exit = asProcessExit((code) => {
      exits.push(code);
    });
    let h;
    let result;
    try {
      h = harness({
        loadProvider: async () => provider(),
        resolveRemoteBuild: async () => ({ timedOut: true }),
      });
      result = await h.run();
      await vi.advanceTimersByTimeAsync(20);
    } finally {
      process.exit = originalExit;
    }
    expect(h.calls.build.length).toBe(1);
    expect(labelled(h.stderr, 'cache')[0]).toMatch(/did not answer within 30s; building instead/);
    expect(result.uploadsAbandoned).toBe(true);
    expect(exits).toEqual([]);
  });

  test('a provider that cannot be loaded says so ONCE and builds', async () => {
    const h = harness({
      loadProvider: async () => ({ unavailable: 'the EAS build cache needs the `eas-build-cache-provider` package' }),
    });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(h.calls.resolveRemoteBuild.length).toBe(0);
    expect(h.calls.build.length).toBe(1);
    const lines = h.stderr.filter((l) => /provider not usable/.test(l));
    expect(lines.length).toBe(1);
    expect(lines[0]).toMatch(/eas-build-cache-provider/);
  });

  test('a logged-out EAS session skips the remote tier and says so, once', async () => {
    const h = harness({
      loadProvider: async () => ({ ...provider(), owner: 'th3rd-wave' }),
      easAuth: async () => ({ failed: true, code: 'logged-out', reason: 'Not logged in' }),
      resolveRemoteBuild: never('the provider'),
      uploadRemoteBuild: never('the provider'),
    });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(h.calls.build.length).toBe(1);
    const lines = h.stderr.filter((l) => /eas is not authenticated/.test(l));
    expect(lines.length).toBe(1);
    expect(lines[0]).toMatch(/eas login/);
    expect(lines[0]).toMatch(/EXPO_TOKEN/);
    expect(lines[0]).toMatch(/local cache only/);
  });

  test('the session is checked with the owner the config named, and only once', async () => {
    const h = harness({
      loadProvider: async () => ({ ...provider(), owner: 'th3rd-wave' }),
    });
    await h.run();
    expect(h.calls.easAuth.length).toBe(1);
    expect(h.calls.easAuth[0]?.owner).toBe('th3rd-wave');
    expect(h.calls.easAuth[0]?.projectRoot).toBe(root);
  });

  test('a custom provider is never asked about EAS at all', async () => {
    const h = harness({ loadProvider: async () => provider('./p.cjs') });
    await h.run();
    expect(h.calls.easAuth.length).toBe(0);
    expect(h.calls.resolveRemoteBuild.length).toBe(1);
  });

  test('a session that could not be established changes nothing', async () => {
    const h = harness({
      loadProvider: async () => provider(),
      easAuth: async () => ({ unknown: 'eas whoami timed out after 15000ms' }),
    });
    await h.run();
    expect(h.calls.resolveRemoteBuild.length).toBe(1);
    expect(!h.stderr.some((l) => /not authenticated/.test(l))).toBeTruthy();
  });

  test('a session on the wrong account warns, naming both, and still consults the cache', async () => {
    const h = harness({
      loadProvider: async () => ({ ...provider(), owner: 'th3rd-wave' }),
      easAuth: async () => ({ failed: true, code: 'wrong-account', account: 'janic', owner: 'th3rd-wave' }),
    });
    await h.run();
    expect(h.calls.resolveRemoteBuild.length).toBe(1);
    const line = h.stderr.find((l) => /janic/.test(l));
    expect(line).toMatch(/th3rd-wave/);
    expect(line).toMatch(/anyway/);
  });

  test('a provider failure that reads as auth gets the auth note, not the generic one', async () => {
    const h = harness({
      loadProvider: async () => provider(),
      easAuth: async () => ({ unknown: 'offline' }),
      resolveRemoteBuild: async () => ({ failed: 'Error: Not logged in' }),
    });
    await h.run();
    expect(labelled(h.stderr, 'cache')[0]).toMatch(/eas is not authenticated \(Error: Not logged in\)/);
    expect(!h.stderr.some((l) => /could not be used/.test(l))).toBeTruthy();
  });

  test('a failed upload is a note, never a failed run', async () => {
    const h = harness({
      loadProvider: async () => provider(),
      uploadRemoteBuild: async () => ({ failed: '403 forbidden' }),
    });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(h.stdout.length).toBe(1);
    expect(labelled(h.stderr, 'cache').at(-1)).toMatch(/upload failed: 403 forbidden/);
  });
});

describe('--no-build-cache', () => {
  test('looks nothing up: not the local cache, not the provider', async () => {
    let activeReport: ReturnType<typeof buildReport> | undefined;
    await withNativeBuildRun(
      testContext(),
      root,
      { command: 'android', platform: 'android', slot: 'default' },
      async (claim) => {
        const progress = startBuildProgress({ root, platform: 'android', slot: 'default', claim });
        try {
          const h = harness({
            progress,
            useBuildCache: false,
            storeCached: (_platform: string, _key: string, path: string) => {
              const active = parseActiveBuild(readWorkspaceState(root)?.[ACTIVE_BUILD_KEY]);
              assert(active);
              activeReport = buildReport(active, { state: 'running', history: undefined });
              return path;
            },
            resolveCached: never('the local cache'),
            loadProvider: async () => ({ provider: { easCli: '/fixture/eas' }, name: 'eas' }),
            resolveRemoteBuild: never('the provider'),
          });
          const result = await h.run();
          expect(result.ok).toBe(true);
          expect(h.calls.build.length).toBe(1);
          assert(result.facts);
          expect(result.facts.cacheHit).toBe(false);
          expect(result.facts.cacheSkipped).toBe(true);
          expect(labelled(h.stderr, 'fingerprint')[0]).toMatch(/miss \(--no-build-cache\)/);
        } finally {
          progress.clear();
        }
      },
      { write: () => {} },
    );
    expect(activeReport).toMatchObject({ outcome: 'cold', outcomeKnown: true });
    expect(activeReport).not.toHaveProperty('cacheLookupOutcome');
  });

  test('computes a fresh fingerprint without consulting the index', async () => {
    const consulted: (boolean | undefined)[] = [];
    const h = harness({
      useBuildCache: false,
      fingerprintForBuild: async (_root: string, _target: FingerprintTarget, { consult }: { consult?: boolean }) => {
        consulted.push(consult);
        return {
          fingerprint: androidFingerprint(FINGERPRINT),
          check: null,
        };
      },
    });
    expect((await h.run()).ok).toBe(true);
    expect(consulted).toEqual([false]);
  });

  test('still STORES -- over the entry it was told not to trust -- and still uploads', async () => {
    const h = harness({
      useBuildCache: false,
      loadProvider: async () => ({ provider: { easCli: '/fixture/eas' }, name: 'eas' }),
    });
    await h.run();
    expect(h.calls.storeCached[0]?.[3]).toEqual({
      overwrite: true,
      inputs: { schema: FINGERPRINT_SCHEMA, hash: FINGERPRINT, inputs: [] },
      assetManifest: null,
    });
    expect(h.calls.uploadRemoteBuild.length).toBe(1);
  });

  test('a default run stores without overwriting: two worktrees at the same fingerprint agree', async () => {
    const h = harness();
    await h.run();
    expect(h.calls.storeCached[0]?.[3]).toEqual({
      overwrite: false,
      inputs: { schema: FINGERPRINT_SCHEMA, hash: FINGERPRINT, inputs: [] },
      assetManifest: null,
    });
  });
});

describe('single-flight builds', () => {
  const heldBy = (pid = 41233, projectRoot = '/w/app-999') => ({
    held: {
      pid,
      projectRoot,
      startedAt: '2026-08-25T10:00:00.000Z',
      logFile: `${projectRoot}/.stim/logs/build-android.ndjson`,
    },
    path: '/home/build-locks/android-key.lock',
  });

  test('the lock is attempted only after BOTH cache levels have missed, and released after the store', async () => {
    const h = harness({ loadProvider: async () => ({ provider: { easCli: '/fixture/eas' }, name: 'eas' }) });
    await h.run();
    expect(
      h.calls.order.filter((o) =>
        ['resolveCached', 'resolveRemoteBuild', 'acquireLock', 'build', 'storeCached', 'releaseLock'].includes(o),
      ),
    ).toEqual(['resolveCached', 'resolveRemoteBuild', 'acquireLock', 'build', 'storeCached', 'releaseLock']);
    expect(h.calls.acquireLock[0]?.platform).toBe('android');
    expect(h.calls.acquireLock[0]?.key).toBe(CACHE_KEY);
    expect(h.calls.acquireLock[0]?.root).toBe(root);
    expect(h.calls.acquireLock[0]?.logFile).toMatch(/build-android\.ndjson$/);
  });

  test('a cache hit at either level never takes the lock', async () => {
    const local = harness({ resolveCached: () => '/cache/app-debug.apk', build: never('the build') });
    await local.run();
    expect(local.calls.acquireLock.length).toBe(0);

    const remote = harness({
      loadProvider: async () => ({ provider: { easCli: '/fixture/eas' }, name: 'eas' }),
      resolveRemoteBuild: async () => ({ appPath: '/downloads/app-debug.apk' }),
      build: never('the build'),
    });
    await remote.run();
    expect(remote.calls.acquireLock.length).toBe(0);
  });

  test('--no-build-cache neither waits nor acquires', async () => {
    const h = harness({
      useBuildCache: false,
      acquireLock: never('the lock'),
      waitForBuild: never('the wait'),
    });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(h.calls.build.length).toBe(1);
  });

  test('a lock whose claim needs an identity this process cannot record refuses, and builds nothing', async () => {
    const h = harness({
      acquireLock: () => {
        throw new ClaimUnavailableError('NATIVE_UNAVAILABLE (no prebuilt binary for this platform)');
      },
    });
    const result = await h.run();
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('STIM_CLAIM_UNAVAILABLE');
    expect(String(result.error?.remedy)).toMatch(/unique-pid/);
    expect(h.calls.build).toHaveLength(0);
    expect(h.stderr.join('\n')).not.toMatch(/building anyway/);
  });

  test('a lock Stim cannot resolve refuses with the command that clears that claim', async () => {
    const claim = join(home, 'build-locks', 'android-key.lock', 'exclusive', 'mystery.claim');
    const h = harness({
      acquireLock: () => {
        throw new ClaimRefusedError({
          claimPath: claim,
          root: join(home, 'build-locks', 'android-key.lock'),
          reason: 'its process identity token does not decode',
          label: 'android build',
        });
      },
    });
    const result = await h.run();
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('STIM_CLAIM_REFUSED');
    expect(String(result.error?.remedy)).toContain(claimRemoveCommand(claim));
    expect(h.calls.build).toHaveLength(0);
  });

  test('the loser waits, installs the artifact, and compiles nothing', async () => {
    const waited = join(home, 'build-cache', 'android', CACHE_KEY, 'app-debug.apk');
    const h = harness({
      acquireLock: () => heldBy(41233, '/w/app-999'),
      waitForBuild: async () => ({ hit: waited, waitedMs: 761000 }),
      build: never('the build'),
      prebuild: never('prebuild'),
      storeCached: never('the store'),
      planPrebuildFor: () => 'generate',
    });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(h.calls.releaseLock.length).toBe(0);
    expect(h.calls.install[0]?.apkPath).toBe(waited);
    assert(result.facts);
    expect(result.facts.cacheHit).toBe('local');
    expect(result.facts.waitedForBuild).toEqual({ pid: 41233, ms: 761000 });
    expect(h.stderr.join('\n')).toMatch(
      /waited 12m41s for \/w\/app-999's build -> installed from cache -- stim guide lifecycle concurrency/,
    );
  });

  test('a run that did not wait reports waitedForBuild: null', async () => {
    const h = harness();
    const facts = (await h.run()).facts;
    assert(facts);
    expect(facts.waitedForBuild).toBe(null);
  });

  test('the wait is announced, and its progress reaches stderr as it happens', async () => {
    const h = harness({
      acquireLock: () => heldBy(),
      waitForBuild: async ({ out }: { out: (line: string) => void }) => {
        out('build       waiting on /w/app-999 (pid 41233, 4m elapsed) -- tail /w/app-999/x.ndjson');
        return { hit: '/cache/app-debug.apk', waitedMs: 240000 };
      },
    });
    await h.run();
    const err = h.stderr.join('\n');
    expect(err).toMatch(/\/w\/app-999 is already building[^\n]+ -- stim guide lifecycle concurrency/);
    expect(err).toMatch(/waiting on \/w\/app-999 \(pid 41233, 4m elapsed\)/);
    expect(h.stdout.length).toBe(1);
  });

  test.each([false, true])('a missing artifact is rebuilt after a released lock: %s', async (released) => {
    let acquires = 0;
    const h = harness({
      acquireLock: () => (++acquires === 1 ? heldBy() : { acquired: true, path: '/lock', lock: { pid: process.pid } }),
      waitForBuild: async () =>
        released
          ? { lockReleased: true as const, waitedMs: 4000 }
          : { builderFailed: 'the builder (pid 41233) is gone', waitedMs: 4000 },
    });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(acquires).toBe(2);
    expect(h.calls.build.length).toBe(1);
    expect(h.calls.releaseLock.length).toBe(1);
    expect(result.facts?.waitedForBuild).toBeNull();
    expect(/FAILED without an artifact|RETRY:/.test(h.stderr.join('\n'))).toBe(!released);
  });

  test('replacement builders share one wait deadline including lock acquisition time', async () => {
    let clock = 0;
    let acquires = 0;
    const ceilings: (number | undefined)[] = [];
    const h = harness({
      now: () => clock,
      acquireLock: () => {
        if (++acquires === 3) clock += 60000;
        return heldBy(41233 + acquires);
      },
      waitForBuild: async ({ ceilingMs }: { ceilingMs?: number }) => {
        ceilings.push(ceilingMs);
        clock += ceilings.length === 1 ? 60 * 60000 : 29 * 60000;
        return { builderFailed: 'the builder is gone', waitedMs: 0 };
      },
    });
    const result = await h.run();
    expect(result.ok).toBe(false);
    expect(acquires).toBe(3);
    expect(ceilings).toEqual([90 * 60000, 30 * 60000]);
    expect(h.calls.build).toHaveLength(0);
    expect(h.calls.releaseLock).toHaveLength(0);
    expect(result.error?.code).toBe('STIM_BUILD_WAIT_TIMEOUT');
    expect(h.stderr.join('\n')).toMatch(/41236/);
  });

  test('a build that THROWS releases the lock on the way out', async () => {
    const h = harness({
      build: async () => {
        throw new Error('gradle exploded');
      },
    });
    await expect(() => h.run()).rejects.toThrow(/gradle exploded/);
    expect(h.calls.releaseLock.length).toBe(1);
  });

  test('a wait that hits its ceiling is a refusal with a code, not a crash', async () => {
    const h = harness({
      acquireLock: () => heldBy(),
      waitForBuild: async () => {
        throw makeError('Waited 90m ... The lock is /home/build-locks/android-key.lock', {
          code: 'STIM_BUILD_WAIT_TIMEOUT',
          lockPath: '/home/build-locks/android-key.lock',
        });
      },
    });
    const result = await h.run();
    expect(result.ok).toBe(false);
    assert(result.error);
    expect(result.error.code).toBe('STIM_BUILD_WAIT_TIMEOUT');
    expect(h.calls.build.length).toBe(0);
  });

  test('a claim that becomes unresolvable during the wait refuses with its remedy, and builds nothing', async () => {
    const claim = join(home, 'build-locks', 'android-key.lock', 'exclusive', 'mystery.claim');
    const h = harness({
      acquireLock: () => heldBy(),
      waitForBuild: async () => {
        throw new ClaimRefusedError({
          claimPath: claim,
          root: join(home, 'build-locks', 'android-key.lock'),
          reason: 'its process identity token does not decode',
          label: 'android build',
        });
      },
    });
    const result = await h.run();
    expect(result.error?.code).toBe('STIM_CLAIM_REFUSED');
    expect(String(result.error?.remedy)).toContain(claimRemoveCommand(claim));
    expect(h.calls.build).toHaveLength(0);
  });
});

describe('Contract 4: state.json.lastBuild', () => {
  test('is written on success with every field the contract names', async () => {
    const h = harness();
    const result = await h.run();
    const { lastBuild } = readState();
    expect(lastBuild.status).toBe('ok');
    expect(lastBuild.errorCode).toBe(undefined);
    expect(lastBuild.platform).toBe('android');
    expect(lastBuild.fingerprint).toBe(FINGERPRINT);
    expect(lastBuild.cacheKey).toBe(CACHE_KEY);
    expect(lastBuild.cacheHit).toBe(false);
    assert(result.facts);
    expect(lastBuild.appPath).toBe(result.facts.appPath);
    expect(lastBuild.bundleId).toBe('com.example.app');
    expect(Number.isFinite(lastBuild.durationMs)).toBeTruthy();
  });

  test('MERGES: the supervisor and collector keys survive the write', async () => {
    writeWorkspaceState(root, {
      supervisor: { pid: 41233, port: 8082, mode: 'bare-inproc', startedAt: 'then' },
      collectors: { ios: { pid: 777, startedAt: 'then' } },
    });
    await harness().run();
    const state = readState();
    expect(state.supervisor).toEqual({ pid: 41233, port: 8082, mode: 'bare-inproc', startedAt: 'then' });
    expect(state.collectors).toEqual({ ios: { pid: 777, startedAt: 'then' } });
    expect(state.lastBuild.status).toBe('ok');
    expect(state.lastAndroidBuild).toEqual(state.lastBuild);
  });

  test('a state file that cannot be written is a warning, not a failed run', async () => {
    const h = harness({
      recordBuild: () => {
        throw new Error('read-only volume');
      },
    });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(h.stderr.some((l) => /read-only volume/.test(l))).toBeTruthy();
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

describe('Contract 5: the device-log collector', () => {
  test('the previous android collector, proven ours, is killed first -- replaced, not duplicated', async () => {
    writeWorkspaceState(root, {
      collectors: { android: { pid: PREVIOUS_COLLECTOR_PID, startedAt: 'then' }, ios: { pid: 777, startedAt: 'then' } },
    });
    const h = harness({ verifyCollector: () => ({ status: 'ours' as const }), pidAlive: () => false });
    await h.run();
    expect(h.calls.kill).toEqual([[PREVIOUS_COLLECTOR_PID, 'SIGTERM']]);
    expect(h.calls.logStarts.length).toBe(1);
  });

  test('a previous android collector proven gone is left alone, never signalled', async () => {
    writeWorkspaceState(root, { collectors: { android: { pid: PREVIOUS_COLLECTOR_PID, startedAt: 'then' } } });
    const h = harness({ verifyCollector: () => ({ status: 'gone' as const }) });
    await h.run();
    expect(h.calls.kill).toEqual([]);
    expect(h.calls.logStarts.length).toBe(1);
  });

  test('a previous android collector that cannot be proven ours is retained and blocks replacement', async () => {
    writeWorkspaceState(root, { collectors: { android: { pid: PREVIOUS_COLLECTOR_PID, startedAt: 'then' } } });
    const h = harness({
      verifyCollector: () => ({
        status: 'unverified' as const,
        reason: `pid ${PREVIOUS_COLLECTOR_PID} does not run this workspace's android log collector`,
      }),
    });
    await h.run();
    expect(h.calls.kill).toEqual([]);
    expect(h.calls.logStarts.length).toBe(0);
    expect(
      h.stderr.some((l) => l.includes(`pid ${PREVIOUS_COLLECTOR_PID}`) && /cannot be verified/.test(l)),
    ).toBeTruthy();
  });

  test('the default ownership check is wired through: a live process with a persisted identity is signalled', async () => {
    const child = await spawnFakeCollector(collectorProcessTitle('android', root));
    try {
      writeWorkspaceState(root, {
        collectors: { android: { pid: child.pid, processToken: captureProcessToken(child.pid!) } },
      });
      const signalled: Array<[number, NodeJS.Signals]> = [];
      const result = killPreviousCollector(root, {
        kill: (pid, sig) => {
          signalled.push([pid, sig]);
          return true;
        },
      });
      expect(result).toBe(child.pid);
      expect(signalled).toEqual([[child.pid, 'SIGTERM']]);
    } finally {
      child.kill('SIGKILL');
      await collectorExits(child);
    }
  }, 20_000);

  test('the default ownership check is wired through: a live process that cannot be proven is left running and noted', async () => {
    const child = await spawnFakeCollector(null);
    try {
      const notes: string[] = [];
      const result = killPreviousCollector(root, {
        collectors: { android: { pid: child.pid as number } },
        isAlive: () => true,
        note: (line) => notes.push(line),
        kill: () => {
          throw new Error('must not be called');
        },
      });
      expect(result).toBe(null);
      expect(notes.length).toBe(1);
      expect(notes[0]).toMatch(/not signalled/);
    } finally {
      child.kill('SIGKILL');
      await collectorExits(child);
    }
  }, 20_000);

  test('the ios collector is left alone', async () => {
    writeWorkspaceState(root, { collectors: { ios: { pid: 777, startedAt: 'then' } } });
    const h = harness();
    await h.run();
    expect(h.calls.kill).toEqual([]);
  });

  test('readiness identifies the current device stream', async () => {
    const h = harness();
    await h.run();
    const verify = h.calls.verify[0];
    expect(verify?.deviceStreamId).toBe('stream-1');
  });

  test('a device log stream that cannot start does not fail the run', async () => {
    const h = harness({ startLogStream: async () => ({ error: 'EAGAIN' }) });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(labelled(h.stderr, 'logs')[0]).toMatch(/EAGAIN/);
    const verify = h.calls.verify[0];
    expect(verify?.deviceStreamId).toBeNull();
  });
});

describe('Contract 1: the launch marker', () => {
  test('a launch writes a marker record into the build log', async () => {
    await harness().run();
    const records = parseNdjsonText(readFileSync(join(workspaceLogsDir(root), 'build-android.ndjson'), 'utf-8'));
    const marker = records.find((r) => r.marker === true);
    expect(marker).toBeTruthy();
    assert(marker);
    expect(marker.src).toBe('build');
    expect(marker.event).toBe('launch_attempt');
    expect(marker.msg).toMatch(/launching com\.example\.app on emulator-5584/);
  });
});

describe('the pure parts', () => {
  test('noDeviceDiagnostic prefers the emulator over the generic remedy, and names the log either way', () => {
    const fatal = 'FATAL | Not enough space to create userdata partition. Available: 1 MB, need 2 MB';
    const lifted = noDeviceDiagnostic({
      reason: 'The emulator exited.',
      logFile: '/ws/.stim/logs/emulator.log',
      remedy: 'Check JAVA_HOME.',
      readLog: () => `INFO | starting\n${fatal}\nFATAL | giving up`,
    });
    expect(lifted.message).toBe(`The emulator exited. The emulator reported: ${fatal}`);
    expect(lifted.remedy).toMatch(/Free disk space/);
    expect(lifted.lines).toEqual(['FATAL | giving up']);
    expect(lifted.logPath).toBe('/ws/.stim/logs/emulator.log');

    const unrecognized = noDeviceDiagnostic({
      reason: 'The emulator exited.',
      logFile: '/ws/.stim/logs/emulator.log',
      remedy: 'Check JAVA_HOME.',
      readLog: () => 'INFO | nothing to see',
    });
    expect(unrecognized.message).toBe('The emulator exited.');
    expect(unrecognized.remedy).toBe('Check JAVA_HOME.');
    expect(unrecognized.lines).toEqual([]);
    expect(unrecognized.logPath).toBe('/ws/.stim/logs/emulator.log');

    const noLog = noDeviceDiagnostic({
      reason: 'The emulator exited.',
      logFile: '/ws/.stim/logs/emulator.log',
      remedy: 'Check JAVA_HOME.',
      readLog: () => '',
    });
    expect(noLog.logPath).toBe(null);
    expect(noLog.remedy).toBe('Check JAVA_HOME.');

    const noSpace = noDeviceDiagnostic({
      reason: 'ENOSPC: no space left on device, write',
      logFile: '/ws/.stim/logs/emulator.log',
      remedy: 'Check JAVA_HOME.',
      readLog: () => '',
    });
    expect(noSpace.remedy).toMatch(/~\/.android\/avd/);
    expect(noSpace.remedy).toMatch(/several GB/);
    expect(noSpace.remedy).not.toMatch(/JAVA_HOME/);

    const noSpaceWithUnrelatedFatal = noDeviceDiagnostic({
      reason: 'ENOSPC: no space left on device, write',
      logFile: '/ws/.stim/logs/emulator.log',
      remedy: 'Check JAVA_HOME.',
      readLog: () => "PANIC: Missing emulator engine program for 'arm64' CPU.",
    });
    expect(noSpaceWithUnrelatedFatal.remedy).toMatch(/~\/.android\/avd/);
    expect(noSpaceWithUnrelatedFatal.remedy).not.toMatch(/JAVA_HOME|Fix what the emulator reported/);

    const remoteNoSpace = noDeviceDiagnostic({
      reason: 'ENOSPC: remote profile write failed',
      logFile: '/ws/.stim/logs/emulator.log',
      remedy: 'Inspect the remote device.',
      localEmulator: false,
      readLog: () => 'FATAL | Not enough space to create userdata partition.',
    });
    expect(remoteNoSpace.remedy).toBe('Inspect the remote device.');
    expect(remoteNoSpace.logPath).toBe(null);
  });

  test('killPreviousCollector signals a pid proven ours and tolerates a dead one', () => {
    const signalled: Array<[number, NodeJS.Signals]> = [];
    const ours = () => ({ status: 'ours' as const });
    expect(
      killPreviousCollector(root, {
        collectors: { android: { pid: PREVIOUS_COLLECTOR_PID } },
        verify: ours,
        kill: (pid, sig) => {
          signalled.push([pid, sig]);
          return true;
        },
      }),
    ).toBe(PREVIOUS_COLLECTOR_PID);
    expect(signalled).toEqual([[PREVIOUS_COLLECTOR_PID, 'SIGTERM']]);
    expect(
      killPreviousCollector(root, {
        collectors: { android: { pid: PREVIOUS_COLLECTOR_PID } },
        verify: ours,
        kill: () => {
          throw new Error('ESRCH');
        },
      }),
    ).toBe(null);
    expect(
      killPreviousCollector(root, {
        collectors: {},
        verify: ours,
        kill: () => {
          throw new Error('must not be called');
        },
      }),
    ).toBe(null);
    expect(
      killPreviousCollector(root, {
        collectors: { android: { pid: process.pid } },
        verify: ours,
        kill: () => {
          throw new Error('must not be called');
        },
      }),
    ).toBe(null);
  });

  test('killPreviousCollector leaves a pid proven gone alone, and never signals it', () => {
    expect(
      killPreviousCollector(root, {
        collectors: { android: { pid: PREVIOUS_COLLECTOR_PID } },
        verify: () => ({ status: 'gone' as const }),
        kill: () => {
          throw new Error('must not be called');
        },
      }),
    ).toBe(null);
  });

  test('killPreviousCollector leaves an unverified pid running, notes it, and does not signal it', () => {
    const notes: string[] = [];
    expect(
      killPreviousCollector(root, {
        collectors: { android: { pid: PREVIOUS_COLLECTOR_PID } },
        verify: () => ({
          status: 'unverified' as const,
          reason: `pid ${PREVIOUS_COLLECTOR_PID} does not run this workspace's collector`,
        }),
        note: (line) => notes.push(line),
        kill: () => {
          throw new Error('must not be called');
        },
      }),
    ).toBe(null);
    expect(notes.length).toBe(1);
    expect(notes[0]).toMatch(/not signalled/);
  });
});

describe('launch verification', () => {
  test.each([
    { created: true, adopting: false, event: 'bundle_response_finished', state: true, waitedMs: 26000 },
    { created: false, adopting: true, event: 'bundle_response_finished', state: true, waitedMs: 26000 },
    { created: false, adopting: false, event: 'bundle_response_finished', state: 'unverified', waitedMs: 20000 },
    { created: true, adopting: false, event: null, state: 'unverified', waitedMs: 60000 },
    { created: false, adopting: true, event: null, state: 'unverified', waitedMs: 60000 },
    { created: true, adopting: false, event: 'bundle_response_started', state: 'bundling', waitedMs: 60000 },
    { created: true, adopting: false, event: 'bundle_response_failed', state: 'fatal', waitedMs: 23000 },
  ])(
    'created=$created, adopting=$adopting, bundle=$event verifies as $state after $waitedMs ms',
    async ({ created, adopting, event, state, waitedMs }) => {
      const crashes = vi.spyOn(crashDiagnostics, 'captureNativeCrashes').mockResolvedValue([]);
      const reset = vi.spyOn(androidDevices, 'resetAdoptedAvd').mockResolvedValue();
      let elapsed = 0;
      try {
        const h = harness({
          ensureDevice: async () => ({
            avdName: 'stim-app-412',
            consolePort: 5584,
            owned: true,
            created,
            ...(adopting ? { adoptionPending: true } : {}),
          }),
          verifyLaunched: async (args: Parameters<typeof verifyLaunch>[0]) => {
            const started = Number(args?.since);
            return verifyLaunch({
              ...args,
              now: () => started + elapsed,
              sleep: async (ms) => {
                elapsed += ms;
              },
              readRecords: () =>
                elapsed >= 23000 && event
                  ? [
                      {
                        ts: started + 23000,
                        platform: 'android',
                        event: 'bundle_response_started',
                        requestId: 'cold-launch',
                      },
                      ...(event === 'bundle_response_started'
                        ? []
                        : [
                            {
                              ts: started + 23000,
                              platform: 'android',
                              event,
                              requestId: 'cold-launch',
                              msg: event === 'bundle_response_failed' ? 'Bundle delivery failed' : 'Bundle response',
                            },
                          ]),
                    ]
                  : [],
              readDeviceRecords: () => [],
              readClientRecords: () => [],
              processAlive: () => true,
            });
          },
        });
        const result = await h.run();
        expect(elapsed).toBe(waitedMs);
        expect(result.ok).toBe(state !== 'fatal');
        expect(result.error?.code).toBe(state === 'fatal' ? 'STIM_LAUNCH_FAILED' : undefined);
        expect(result.facts?.launched).toBe(state === 'fatal' ? undefined : state);
        expect(h.stderr.join('\n').includes('60s for bundle load (new emulator)')).toBe(created);
        expect(h.stderr.join('\n').includes('60s for bundle load (adopted emulator)')).toBe(adopting);
        expect(reset).toHaveBeenCalledTimes(adopting ? 1 : 0);
        expect(h.stderr.join('\n').includes(`within ${waitedMs / 1000}s`)).toBe(state === 'unverified');
      } finally {
        crashes.mockRestore();
        reset.mockRestore();
      }
    },
  );

  test('every crash check of one launch verification shares one device clock sample', async () => {
    const adbCalls: string[][] = [];
    setExecutor(
      makeExecutor({
        runFileQuiet: (file, args) => {
          if (file !== 'adb') return null;
          adbCalls.push(args);
          return args.includes('date') ? String(Date.now()) : '';
        },
      }),
    );
    try {
      const h = harness({
        verifyLaunched: async (args: Parameters<typeof verifyLaunch>[0]) => {
          for (let check = 0; check < 3; check++) await args?.readNativeCrashes?.();
          return { verified: true, processAlive: true, waitedMs: 2500, errors: [] };
        },
      });
      expect((await h.run()).ok).toBe(true);
      expect(adbCalls.filter((args) => args.includes('date'))).toHaveLength(1);
      expect(adbCalls.filter((args) => args.includes('logcat')).length).toBeGreaterThanOrEqual(3);
    } finally {
      resetExecutor();
    }
  });

  test.each([
    [
      'exact package name',
      'com.example.app',
      'Fatal signal 5 (SIGTRAP), code 128 (SI_KERNEL), fault addr 0x0 in tid 3425 (mqt_v_native), pid 3128 (com.example.app)',
    ],
    [
      '15-char Bionic /proc/self/comm tail truncation',
      'com.appandflow.stim',
      'Fatal signal 6 (SIGABRT), code -1 (SI_QUEUE) in tid 3425 (main), pid 3128 (appandflow.stim)',
    ],
  ])(
    'a libc fatal signal for the app pid fails the launch while its process is still alive (%s)',
    async (_, pkg, msg) => {
      writeFileSync(join(root, 'android', 'app', 'build.gradle'), `android {\n  namespace "${pkg}"\n}\n`);
      const h = harness({
        verifyLaunched: async () => ({
          verified: true,
          processAlive: true,
          waitedMs: 12800,
          errors: [
            {
              src: 'device',
              platform: 'android',
              proc: 'libc(3128)',
              level: 'fatal',
              msg,
            },
          ],
        }),
      });
      const result = await h.run();
      const text = h.stderr.join('\n');
      expect(result.ok).toBe(false);
      expect(result.error?.code).toBe('STIM_LAUNCH_FAILED');
      expect(text).toContain('the app reported a native crash');
      expect(text).toContain('Fix the crash, then run `stim android` again');
      expect(text).toContain('Metro reload cannot recover it.');
      expect(text).not.toContain('Fast Refresh should apply the edit');
    },
  );

  test.each([
    [
      'mismatched pid',
      'libc(9999)',
      'Fatal signal 5 (SIGTRAP), code 128 (SI_KERNEL), fault addr 0x0 in tid 3425 (mqt_v_native), pid 3128 (com.example.app)',
    ],
    [
      'mismatched package',
      'libc(3128)',
      'Fatal signal 5 (SIGTRAP), code 128 (SI_KERNEL), fault addr 0x0 in tid 3425 (mqt_v_native), pid 3128 (com.other.app)',
    ],
    [
      'non-libc tag',
      'AndroidRuntime(3128)',
      'Fatal signal 5 (SIGTRAP), code 128 (SI_KERNEL), fault addr 0x0 in tid 3425 (mqt_v_native), pid 3128 (com.example.app)',
    ],
    [
      'malformed ppid token',
      'libc(3128)',
      'Fatal signal 5 (SIGTRAP), code 128 (SI_KERNEL), fault addr 0x0 in tid 3425 (mqt_v_native), ppid 3128 (com.example.app)',
    ],
    [
      'conflicting trailing pid',
      'libc(3128)',
      'Fatal signal 5 (SIGTRAP), code 128 (SI_KERNEL), pid 3128 (com.example.app), pid 9999 (com.other.app)',
    ],
  ])('ignores a non-matching fatal signal record (%s)', async (_, proc, msg) => {
    const h = harness({
      verifyLaunched: async () => ({
        verified: true,
        processAlive: true,
        waitedMs: 2500,
        errors: [
          {
            src: 'device',
            platform: 'android',
            proc,
            level: 'fatal',
            msg,
          },
        ],
      }),
    });
    const result = await h.run();
    const text = h.stderr.join('\n');
    expect(result.ok).toBe(true);
    expect(text).not.toContain('the app reported a native crash');
  });

  test("a verified launch reports launched: true and polls this workspace's timeline", async () => {
    const h = harness();
    const result = await h.run();
    assert(result.facts);
    expect(result.facts.launched).toBe(true);
    expect(h.calls.verify[0]?.logsDir).toBe(workspaceLogsDir(root));
    expect(Number.isFinite(h.calls.verify[0]?.since)).toBeTruthy();
    expect(h.calls.verify[0]?.platform).toBe('android');
    expect(h.calls.verify[0]?.timeoutMs).toBe(20000);
  });

  test('a verified launch counts the device log on Android too', async () => {
    const h = harness({
      verifyLaunched: async () => ({
        verified: true,
        processAlive: true,
        waitedMs: 2500,
        errors: [
          { src: 'device', proc: 'ReactNativeJS(1234)', msg: 'a native framework error' },
          {
            src: 'client',
            msg: 'a redbox from the app',
            stack: Array.from({ length: 12 }, (_, i) => ({ file: 'app.tsx', line: i + 1, fn: `frame${i}` })),
          },
        ],
      }),
    });
    const result = await h.run();
    expect(result.facts?.launched).toBe(true);
    expect(h.stdout[0]).toMatch(/^WARNING: .*app errors detected/);
    expect(h.stdout.join('\n')).not.toContain('OK:');
    const text = h.stderr.join('\n');
    expect(text).toMatch(
      /^  launch {6}1 general device error-level record \(not confirmed app errors\); inspect with stim logs --errors --source device$/m,
    );
    expect(text).toMatch(/^  launch {6}a redbox from the app$/m);
    expect(text).toContain('Error stack:');
    expect(text).toContain('at frame9 (app.tsx:10)');
    expect(text).not.toContain('at frame10');
    expect(text).toContain('... 2 more frames');
    expect(text).toContain('stim logs --source all');
    expect(text).not.toMatch(/a native framework error/);
    expect(text).toContain('stim reload android');
    expect(text).toMatch(/Do not run `stim android` unless native inputs changed or the app process exits/);
  });

  test.each(['default', 'phone'])('a native process exit recommends the same slot (%s)', async (slot) => {
    setExecutor(makeExecutor({ runFileQuiet: () => null }));
    onTestFinished(() => resetExecutor());
    const h = harness({
      slot,
      verifyLaunched: async () => ({
        fatal: true,
        processAlive: false,
        errors: [{ src: 'device', msg: 'native crash' }],
      }),
    });
    const result = await h.run();
    expect(result.ok).toBe(false);
    expect(h.stderr.join('\n')).toContain(`run \`stim android${slot === 'default' ? '' : ` --slot ${slot}`}\` again`);
  });

  test.each([
    { name: 'an ANR kill of the app', appId: 'com.example.app', atSeconds: 5, anr: true },
    { name: 'an ANR kill of another app', appId: 'com.example.other', atSeconds: 5, anr: false },
    { name: 'an ANR kill before the launch', appId: 'com.example.app', atSeconds: -600, anr: false },
    {
      name: 'an ANR kill read without a device clock',
      appId: 'com.example.app',
      atSeconds: 5,
      anr: false,
      clock: false,
    },
  ])(
    'a process exit after $name is reported as an ANR only for this launch',
    async ({ appId, atSeconds, anr, clock = true }) => {
      const recordedSystemLog = (now: number) => {
        const at = Math.floor(now / 1000) + atSeconds;
        return [
          '--------- beginning of system',
          `         ${at - 4}.005 I/ActivityManager(  537): Killing 4542:${appId}/u0a145 (adj 0): stop ${appId} due to from pid 5984`,
          `         ${at - 4}.177 I/ActivityManager(  537): Start proc 6004:${appId}/u0a145 for next-top-activity {${appId}/${appId}.MainActivity}`,
          `         ${at}.362 E/ActivityManager(  537): ANR in ${appId}`,
          `         ${at}.362 E/ActivityManager(  537): PID: 6004`,
          `         ${at}.362 E/ActivityManager(  537): Reason: Process ProcessRecord{c0daa15 6004:${appId}/u0a145} failed to complete startup`,
          `         ${at}.362 E/ActivityManager(  537): ErrorId: c0daa159-367a-4d10-bf5f-d20e595e1124`,
          `         ${at}.362 E/ActivityManager(  537): Load: 0.0 / 0.0 / 0.0`,
          `         ${at}.363 I/ActivityManager(  537): Killing 6004:${appId}/u0a145 (adj 900): bg anr`,
        ].join('\n');
      };
      setExecutor(
        makeExecutor({
          runFileQuiet: (file, args) => {
            if (file !== 'adb') return null;
            if (args.includes('date')) return clock ? String(Date.now()) : null;
            return args.includes('system') ? recordedSystemLog(Date.now()) : '';
          },
        }),
      );
      try {
        const h = harness({
          verifyLaunched: async () => ({
            fatal: true,
            processAlive: false,
            waitedMs: 60000,
            errors: [
              { src: 'device', msg: 'Pinning is deprecated since Android Q. Please use trim or other methods.' },
            ],
          }),
        });
        const result = await h.run();
        const text = h.stderr.join('\n');
        expect(result.error?.code).toBe('STIM_LAUNCH_FAILED');
        expect(text.includes('Android killed the app for not responding (ANR)')).toBe(anr);
        expect(text.includes('ANR reason: Process ProcessRecord{c0daa15 6004:com.example.app/u0a145} failed')).toBe(
          anr,
        );
        expect(/host load [\d.]+ on \d+ cores/.test(text)).toBe(anr && process.platform !== 'win32');
        expect(text.includes('again once the load drops')).toBe(anr);
        expect(text.includes('Fix the crash')).toBe(!anr);
        expect(text.includes('Pinning is deprecated')).toBe(!anr);
        const anrRecords = readdirSync(workspaceLogsDir(root))
          .filter((name) => name.startsWith('native-crash-'))
          .map((name) => JSON.parse(readFileSync(join(workspaceLogsDir(root), name), 'utf8')))
          .filter((record) => record.event === 'anr_kill');
        expect(anrRecords.map((record) => record.pid)).toEqual(anr ? [6004] : []);
      } finally {
        resetExecutor();
      }
    },
  );

  test.each([
    ['bundle_build_failed', 'Metro could not build the bundle', 'Fix the JavaScript'],
    ['bundle_response_failed', 'Metro bundle delivery failed', 'Check the Metro logs and device connection'],
  ])('a Metro failure (%s) with a live process recommends reload', async (event, reason, remedy) => {
    const h = harness({
      verifyLaunched: async () => ({
        fatal: true,
        processAlive: true,
        record: { event },
        errors: [{ src: 'metro', msg: 'Unable to resolve module ./missing' }],
      }),
    });
    const result = await h.run();
    const text = h.stderr.join('\n');
    expect(result.ok).toBe(false);
    expect(text).toMatch(/native app is still running/);
    expect(text).toContain(reason);
    expect(text).toContain(remedy);
    expect(text.includes('Fix the JavaScript')).toBe(event === 'bundle_build_failed');
    expect(text).toContain('stim reload android');
    expect(text).toMatch(/Do not run `stim android` unless native inputs changed or the app process exits/);
  });

  test('delivered bundle with unavailable device logs remains unverified without a false Metro diagnosis', async () => {
    const h = harness({
      verifyLaunched: async () => ({ verified: false, record: { event: 'bundle_response_finished' } }),
    });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(result.facts?.launched).toBe(LAUNCH_UNVERIFIED);
    expect(h.stderr.join('\n')).toContain('bundle delivered, but device log evidence is unavailable');
    expect(h.stderr.join('\n')).toContain('when it reports android-reverse-missing, run `stim reload android`');
    expect(h.stderr.join('\n')).not.toContain('no bundle request reached');
  });

  test('unverified timeout after a failed manifest request reports the manifest failure', async () => {
    const h = harness({
      verifyLaunched: async () => ({
        verified: false,
        timedOut: true,
        manifestFailure: { elapsedMs: 6200, statusCode: 500 },
      }),
    });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(result.facts?.launched).toBe(LAUNCH_UNVERIFIED);
    expect(h.stderr.join('\n')).toContain('manifest endpoint');
    expect(h.stderr.join('\n')).toContain('HTTP 500');
    expect(h.stderr.join('\n')).toContain('runtimeVersion.policy: "fingerprint"');
    expect(h.stderr.join('\n')).not.toContain('no bundle request reached');
  });

  test('unverified coverage still reports captured app errors', async () => {
    const h = harness({
      verifyLaunched: async () => ({
        verified: false,
        record: { event: 'bundle_response_finished' },
        errors: [{ src: 'client', msg: 'a redbox from the app' }],
      }),
    });
    const result = await h.run();
    expect(result.facts?.launched).toBe(LAUNCH_UNVERIFIED);
    expect(h.stderr.join('\n')).toContain('a redbox from the app');
    expect(h.stdout[0]).toMatch(/^WARNING: .*app errors detected/);
  });

  test('a bare app with no bundle request is unverified and gets a relaunch remedy', async () => {
    const h = harness({ verifyLaunched: async () => ({ verified: false, timedOut: true, waitedMs: 20000 }) });
    const result = await h.run();
    expect(result.ok).toBe(true);
    assert(result.facts);
    expect(result.facts.launched).toBe('unverified');
    const text = h.stderr.join('\n');
    expect(text).toMatch(/UNVERIFIED/);
    expect(text).not.toMatch(/DEVELOPMENT SERVERS/);
    expect(text).toContain(
      'adb -s emulator-5584 shell am force-stop com.example.app && adb -s emulator-5584 shell am start -n com.example.app/.MainActivity',
    );
    expect(text).not.toMatch(/simctl/);
    expect(h.stdout.join('\n')).toMatch(/UNVERIFIED/);
    expect(h.stdout[0]).toContain(phaseLine('metro', 'state unverified on port 8082'));
  });
});

describe('the launch outcome reaches the timeline', () => {
  test('an unverified launch is a warn record in the build log', async () => {
    const h = harness({ verifyLaunched: async () => ({ verified: false, timedOut: true, waitedMs: 20000 }) });
    await h.run();
    const records = parseNdjsonText(readFileSync(join(workspaceLogsDir(root), 'build-android.ndjson'), 'utf-8'));
    const record = records.find((r) => r.event === 'launch_unverified');
    expect(record).toBeTruthy();
    assert(record);
    expect(record.level).toBe('warn');
  });
});

describe('the workspace directory is gitignored first', () => {
  test('workspace storage is prepared before the build log is opened', async () => {
    const h = harness();
    await h.run();
    expect(h.calls.ensureStorage).toEqual([root]);
  });
});

describe('the port wiring is reported', () => {
  test('a successful debug_http_host write is a phase line and two facts', async () => {
    const h = harness();
    const result = await h.run();
    expect(labelled(h.stderr, 'metro').at(-1)).toMatch(
      /debug_http_host 10\.0\.2\.2:8082 \+ adb reverse tcp:8082->tcp:8082/,
    );
    assert(result.facts);
    expect(result.facts.debugHttpHost).toBe('10.0.2.2:8082');
    expect(result.facts.debugHttpHostNote).toBe(null);
  });

  test('a failed one is a WARNING, a note in the facts, and a record in the timeline', async () => {
    const h = harness({
      launch: () => ({
        ok: true,
        mode: 'am-start',
        reversed: ['tcp:8081->tcp:8082'],
        debugHttpHost: null,
        debugHttpHostNote: 'debug_http_host not written (run-as: package not debuggable); relying on adb reverse',
      }),
    });
    const result = await h.run();
    expect(result.ok).toBe(true);
    const wired = labelled(h.stderr, 'metro').at(-1);
    expect(wired).toMatch(/not debuggable/);
    expect(wired).toMatch(/adb reverse tcp:8081->tcp:8082/);
    assert(result.facts);
    expect(result.facts.debugHttpHost).toBe(null);
    expect(result.facts.debugHttpHostNote).toMatch(/relying on adb reverse/);
    const records = parseNdjsonText(readFileSync(join(workspaceLogsDir(root), 'build-android.ndjson'), 'utf-8'));
    const record = records.find((r) => r.event === 'debug_http_host_failed');
    expect(record).toBeTruthy();
    assert(record);
    expect(record.level).toBe('warn');
  });
});

describe('the dev-client deep link', () => {
  test('the scheme is read from the APK that was just installed, and passed to the launch', async () => {
    const asked: unknown[][] = [];
    const h = harness({
      resolveDevClientScheme: async (projectRoot: string, apkPath: unknown) => {
        asked.push([projectRoot, apkPath]);
        return 'exp+app';
      },
    });
    await h.run();
    expect(asked.length).toBe(1);
    expect(h.calls.launch[0]?.devClientScheme).toBe('exp+app');
    expect(asked[0]).toEqual([root, h.calls.install[0]?.apkPath]);
  });

  test('the deep-link launch says so, and the url is in the facts', async () => {
    const url =
      'exp+app://expo-development-client/?url=http%3A%2F%2F10.0.2.2%3A8082%2F%3FdisableOnboarding%3D1&disableFab=1';
    const h = harness({
      resolveDevClientScheme: async () => 'exp+app',
      launch: () => ({ ok: true, mode: 'deep-link', devClientUrl: url, reversed: [], debugHttpHost: '10.0.2.2:8082' }),
    });
    const result = await h.run();
    expect(labelled(h.stderr, 'launch')[0]).toMatch(/^  launch {6}com\.example\.app \(\d+m?s?\)$/);
    assert(result.facts);
    expect(result.facts.devClientUrl).toBe(url);
  });

  test('a deep link that resolved nothing is a warning, not a failure', async () => {
    const h = harness({
      resolveDevClientScheme: async () => 'exp+app',
      launch: () => ({
        ok: true,
        mode: 'am-start',
        devClientNote:
          'am start -d exp+app://... did not start anything on emulator-5584: Error: Activity not started, unable to resolve Intent; fell back to the launcher activity',
        reversed: [],
        debugHttpHost: '10.0.2.2:8082',
      }),
    });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(labelled(h.stderr, 'metro').some((l) => /unable to resolve Intent/.test(l))).toBeTruthy();
    const records = parseNdjsonText(readFileSync(join(workspaceLogsDir(root), 'build-android.ndjson'), 'utf-8'));
    expect(records.find((r) => r.event === 'dev_client_link_failed')).toBeTruthy();
  });

  test('an unverified launch names the deep link FIRST, as a command that can be pasted', async () => {
    const h = harness({
      resolveDevClientScheme: async () => 'exp+app',
      verifyLaunched: async () => ({ verified: false, timedOut: true, waitedMs: 20000 }),
    });
    await h.run();
    const steps = h.stderr.filter((l) => /^\s+\d+\./.test(l.replace(/^\s{2}\s*/, '  ')));
    const text = h.stderr.join('\n');
    const link = text.indexOf('am start -a android.intent.action.VIEW');
    const picker = text.indexOf('DEVELOPMENT SERVERS');
    expect(link > 0).toBeTruthy();
    expect(link < picker).toBeTruthy();
    expect(text).toContain(
      `adb -s emulator-5584 shell am start -a android.intent.action.VIEW -d ${deviceShellArg(deviceShellArg(androidDevClientUrl('exp+app', 8082)))} --ez EXDevMenuDisableAutoLaunch true`,
    );
    expect(steps.length >= 2).toBeTruthy();
  });

  test('no scheme, no deep link in the guidance', async () => {
    const h = harness({ verifyLaunched: async () => ({ verified: false, timedOut: true, waitedMs: 20000 }) });
    await h.run();
    const text = h.stderr.join('\n');
    expect(text).not.toMatch(/expo-development-client/);
    expect(text).not.toMatch(/DEVELOPMENT SERVERS/);
  });
});

describe('the device identity is recorded', () => {
  test('avdName and deviceName reach the facts and state.json lastBuild', async () => {
    const h = harness();
    const result = await h.run();
    assert(result.facts);
    expect(result.facts.avdName).toBe('stim-app-412');
    expect(result.facts.deviceName).toBe('stim-app-412');
    expect(result.facts.serial).toBe('emulator-5584');
    const lastBuild = readState().lastBuild;
    expect(lastBuild.avdName).toBe('stim-app-412');
    expect(lastBuild.deviceName).toBe('stim-app-412');
  });

  test('a failed install records its exact target without a launch marker', async () => {
    const h = harness({ install: () => ({ failed: true, reason: 'adb install failed' }) });
    const result = await h.run();
    expect(result.ok).toBe(false);
    expect(readState().lastBuild.avdName).toBe('stim-app-412');
    const records = parseNdjsonText(readFileSync(join(workspaceLogsDir(root), 'build-android.ndjson'), 'utf-8'));
    expect(records.find((record) => record.event === 'install_attempt')).toMatchObject({
      platform: 'android',
      appId: 'com.example.app',
      deviceId: 'emulator-5584',
    });
    expect(records.some((record) => record.marker === true)).toBe(false);
  });
});

describe('the APK dev-client scheme', () => {
  const dump = () => readFileSync(join(import.meta.dirname, 'fixtures', 'aapt-xmltree-devclient.txt'), 'utf-8');

  test("the scheme is the launchable activity's, not the longest in the manifest", () => {
    const facts = apkDevClientFacts(dump());
    expect(facts.devClient).toBe(true);
    expect(facts.schemes).toEqual(['th3rdwave']);
    expect(JSON.stringify(facts.schemes)).not.toMatch(/expo-dev-launcher|stripe/);
  });

  test("aapt2's namespace-qualified spelling parses to the same thing", () => {
    const aapt2 = dump().replace(/A: android:/g, 'A: http://schemas.android.com/apk/res/android:');
    expect(apkDevClientFacts(aapt2)).toEqual(apkDevClientFacts(dump()));
  });

  test('an unresolved @0x resource reference is not a scheme', () => {
    const tree = parseXmltree(dump());
    const values: (string | null)[] = [];
    const walk = (n: ReturnType<typeof parseXmltree>) => {
      if ('android:scheme' in n.attrs) values.push(n.attrs['android:scheme']);
      n.children.forEach(walk);
    };
    walk(tree);
    expect(values.includes(null)).toBeTruthy();
    const schemes: readonly (string | null)[] = apkDevClientFacts(dump()).schemes;
    expect(!schemes.includes(null)).toBeTruthy();
  });

  test('an app with no expo-dev-launcher in it is not a dev client', () => {
    const plain = dump()
      .split('\n')
      .filter((l) => !l.includes('devlauncher'))
      .join('\n');
    expect(apkDevClientFacts(plain).devClient).toBe(false);
  });

  test('a manifest with no launchable activity yields no schemes rather than the wrong one', () => {
    const noMain = dump().replace(/android\.intent\.action\.MAIN/g, 'android.intent.action.SEND');
    expect(apkDevClientFacts(noMain).schemes).toEqual([]);
  });

  test('androidDevClientScheme: the APK answers, in both directions', async () => {
    expect(await androidDevClientScheme(root, '/x/app.apk', { dump: async () => dump() })).toBe('th3rdwave');
    writeFileSync(join(root, 'app.json'), JSON.stringify({ expo: { scheme: 'fromconfig' } }));
    const plain = dump()
      .split('\n')
      .filter((l) => !l.includes('devlauncher'))
      .join('\n');
    expect(await androidDevClientScheme(root, '/x/app.apk', { dump: async () => plain })).toBe(undefined);
  });

  test('an unreadable APK falls back to the project config, exactly as iOS does', async () => {
    writeFileSync(join(root, 'app.json'), JSON.stringify({ expo: { scheme: 'fromconfig' } }));
    expect(await androidDevClientScheme(root, '/x/app.apk', { dump: async () => null })).toBe(undefined);
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'app', dependencies: { 'expo-dev-client': '^5.0.0' } }),
    );
    expect(await androidDevClientScheme(root, '/x/app.apk', { dump: async () => null })).toBe('fromconfig');
  });

  test('newestBuildTools sorts by version, not by string', () => {
    expect(newestBuildTools(['34.0.0', '36.0.0', '9.0.0', '35.0.0'])).toBe('36.0.0');
    expect(newestBuildTools(['36.0.0', '36.0.1'])).toBe('36.0.1');
    expect(newestBuildTools(['source.properties', 'NOTICE.txt'])).toBe(null);
    expect(newestBuildTools([])).toBe(null);
  });

  test('findAapt takes the newest build-tools that actually has one', () => {
    const aapt2 = join('/sdk', 'build-tools', '35.0.0', process.platform === 'win32' ? 'aapt2.exe' : 'aapt2');
    const found = findAapt('/sdk', {
      readDir: () => ['35.0.0', '36.0.0'],
      exists: (path) => path === aapt2,
    });
    expect(found).toEqual({ path: aapt2, tool: 'aapt2', version: '35.0.0' });
    expect(
      findAapt('/sdk', {
        readDir: () => {
          throw new Error('ENOENT');
        },
        exists: () => false,
      }),
    ).toBe(null);
    expect(findAapt('/sdk', { readDir: () => ['36.0.0'], exists: () => false })).toBe(null);
  });

  test('dumpApkManifest spells the dump the way each tool wants, and swallows failures', async () => {
    const calls: unknown[][] = [];
    const exec = makeExecutor({
      runFile: (file, args = []) => {
        calls.push([file, ...args]);
        return 'E: manifest (line=2)\n';
      },
    });
    await dumpApkManifest('/x/app.apk', { exec, aapt: { path: '/sdk/aapt', tool: 'aapt', version: '36.0.0' } });
    await dumpApkManifest('/x/app.apk', { exec, aapt: { path: '/sdk/aapt2', tool: 'aapt2', version: '36.0.0' } });
    expect(calls).toEqual([
      ['/sdk/aapt', 'dump', 'xmltree', '/x/app.apk', 'AndroidManifest.xml'],
      ['/sdk/aapt2', 'dump', 'xmltree', '--file', 'AndroidManifest.xml', '/x/app.apk'],
    ]);
    const throwing = makeExecutor({
      runFile: () => {
        throw new Error('Invalid file');
      },
    });
    expect(
      await dumpApkManifest('/x/app.apk', {
        exec: throwing,
        aapt: { path: '/sdk/aapt', tool: 'aapt', version: '36.0.0' },
      }),
    ).toBe(null);
    expect(
      await dumpApkManifest('/x/app.apk', {
        exec: makeExecutor({ runFile: () => 'ERROR: dump failed' }),
        aapt: { path: '/sdk/aapt', tool: 'aapt', version: '36.0.0' },
      }),
    ).toBe(null);
    expect(await dumpApkManifest(null, { exec: throwing })).toBe(null);
  });
});

test('android fingerprints with platforms scoped to android', async () => {
  const seen: Array<{ path: string; options?: Record<string, unknown> }> = [];
  const h = harness({
    fingerprint: async (path: string, options?: Record<string, unknown>) => {
      seen.push({ path, options });
      return androidFingerprint(FINGERPRINT);
    },
  });
  await h.run();
  expect(seen).toHaveLength(2);
  expect(seen.every((call) => call.path === root)).toBe(true);
  expect(seen.every((call) => call.options?.platform === 'android')).toBe(true);
});

describe('concurrency limits', () => {
  test('unset limits change nothing: no slot is taken, no capacity refuses', async () => {
    let slotAcquired = 0;
    const h = harness({
      getLimits: () => ({ maxBuilds: 0, maxDevices: 0 }),
      acquireSlot: async () => {
        slotAcquired++;
        return { acquired: true };
      },
    });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(slotAcquired).toBe(0);
  });

  test.each([[false], [true]])('maxDevices at capacity preserves STIM_AT_CAPACITY with json=%s', async (json) => {
    const capacityCalls: Record<string, unknown>[] = [];
    const recordCapacityRefusal = vi.fn<typeof recordRefusal>();
    const h = harness({
      json,
      wait: false,
      recordCapacityRefusal,
      getLimits: () => ({ maxBuilds: 0, maxDevices: 3 }),
      checkCapacity: async (args: Record<string, unknown>) => {
        capacityCalls.push(args);
        return {
          code: 'STIM_AT_CAPACITY',
          message: 'at capacity',
          remedy: 'stop an environment (stim stop) or raise concurrency.maxDevices',
          max: 1,
        };
      },
    });
    const result = await h.run();
    expect(result.ok).toBe(false);
    expect(h.stdout.map((line) => JSON.parse(line))).toEqual(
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
    assert(result.error);
    expect(result.error).toMatchObject({ code: 'STIM_AT_CAPACITY', message: 'at capacity' });
    expect(recordCapacityRefusal).toHaveBeenCalledTimes(1);
    expect(recordCapacityRefusal).toHaveBeenCalledWith(
      { platform: 'android', max: 1, workspace: workspaceId(root) },
      expect.any(Number),
    );
    expect(h.stderr.join('\n')).not.toContain('stats unavailable');
    const capacityArgs = capacityCalls[0];
    assert(capacityArgs);
    expect(capacityArgs.max).toBe(3);
    expect(h.calls.ensureDevice.length).toBe(0);
    expect(h.stderr.join('\n')).toMatch(/stim stop/);
  });

  test('a non-capacity device refusal is not recorded', async () => {
    const recordCapacityRefusal = vi.fn<typeof recordRefusal>();
    const h = harness({
      recordCapacityRefusal,
      wait: false,
      checkCapacity: async () => ({
        code: 'STIM_CLAIM_UNAVAILABLE',
        message: 'owner unknown',
        remedy: 'inspect claim',
      }),
    });
    const result = await h.run();
    expect(result.ok).toBe(false);
    expect(result.error).toMatchObject({ code: 'STIM_CLAIM_UNAVAILABLE', message: 'owner unknown' });
    expect(recordCapacityRefusal).not.toHaveBeenCalled();
  });

  test('a disk floor refusal stops before any device or build', async () => {
    const h = harness({
      json: true,
      checkBudget: async () => ({ refusal: { code: 'STIM_LOW_DISK', message: 'low', remedy: 'stim gc' } }),
    });
    const result = await h.run();
    expect(result.ok).toBe(false);
    expect(JSON.parse(h.stdout[0]!)).toMatchObject({ code: 'STIM_LOW_DISK' });
    expect(h.calls.ensureDevice.length).toBe(0);
    expect(h.calls.build.length).toBe(0);
  });

  test('maxBuilds takes a slot to build and releases it, with the right args', async () => {
    const slotCalls: Record<string, unknown>[] = [];
    let released = 0;
    const h = harness({
      getLimits: () => ({ maxBuilds: 2, maxDevices: 0 }),
      acquireSlot: async (args: Record<string, unknown>) => {
        slotCalls.push(args);
        return { acquired: true, path: '/slot', index: 0, slot: { pid: process.pid } };
      },
      releaseSlot: () => {
        released++;
        return true;
      },
    });
    const result = await h.run();
    expect(result.ok).toBe(true);
    const slotArgs = slotCalls[0];
    expect(slotArgs).toBeTruthy();
    assert(slotArgs);
    expect(slotArgs.max).toBeUndefined();
    expect(slotArgs.root).toBe(root);
    expect(released).toBe(1);
  });

  test('a slot whose claim needs an identity this process cannot record refuses, and builds nothing', async () => {
    const h = harness({
      getLimits: () => ({ maxBuilds: 2, maxDevices: 0 }),
      acquireSlot: async () => {
        throw new ClaimUnavailableError('NATIVE_UNAVAILABLE (no prebuilt binary for this platform)');
      },
    });
    const result = await h.run();
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('STIM_CLAIM_UNAVAILABLE');
    expect(h.calls.build).toHaveLength(0);
    expect(h.stderr.join('\n')).not.toMatch(/building anyway/);
  });

  test("a waiter that installs another workspace's artifact never consumes a slot", async () => {
    let slotAcquired = 0;
    let built = 0;
    const h = harness({
      getLimits: () => ({ maxBuilds: 2, maxDevices: 0 }),
      acquireLock: () => ({ held: { pid: 41233, projectRoot: '/w/other', logFile: null } }),
      waitForBuild: async () => ({ hit: fakeApk(), waitedMs: 5000 }),
      acquireSlot: async () => {
        slotAcquired++;
        return { acquired: true };
      },
      build: async () => {
        built++;
        return makeAndroidBuildSuccess({ apkPath: fakeApk(), durationMs: 1 });
      },
    });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(slotAcquired).toBe(0);
    expect(built).toBe(0);
  });
});

test('apkPackage reads the manifest root package and null on garbage', () => {
  const dump =
    'N: android=http://schemas.android.com/apk/res/android\nE: manifest (line=1)\n  A: package="com.example.blank" (Raw: "com.example.blank")\n  E: application (line=5)\n';
  expect(apkPackage(dump)).toBe('com.example.blank');
  expect(apkPackage('')).toBe(null);
  expect(apkPackage(null)).toBe(null);
});

describe('variant resolution', () => {
  test('flag > setting > default', () => {
    expect(resolveVariant('productionRelease', { android: { variant: 'productionDebug' } })).toBe('productionRelease');
    expect(resolveVariant(null, { android: { variant: 'productionRelease' } })).toBe('productionRelease');
    expect(resolveVariant('  ', { android: { variant: 'productionRelease' } })).toBe('productionRelease');
    expect(resolveVariant(null, {})).toBe(null);
    expect(resolveVariant(null, null)).toBe(null);
  });

  test('androidVariantSetting reads android.variant and nothing shaped differently', () => {
    expect(androidVariantSetting({ android: { variant: ' productionRelease ' } })).toBe('productionRelease');
    expect(androidVariantSetting({ android: { variant: '' } })).toBe(null);
    expect(androidVariantSetting({ android: [] })).toBe(null);
    expect(androidVariantSetting(null)).toBe(null);
  });

  test('a variant is release-shaped exactly when its BUILD TYPE suffix is release', () => {
    expect(isReleaseVariant('release')).toBe(true);
    expect(isReleaseVariant('Release')).toBe(true);
    expect(isReleaseVariant('productionRelease')).toBe(true);
    expect(isReleaseVariant(' previewRelease ')).toBe(true);
    expect(isReleaseVariant('debug')).toBe(false);
    expect(isReleaseVariant('productionDebug')).toBe(false);
    expect(isReleaseVariant('releaseCandidateDebug')).toBe(false);
    expect(isReleaseVariant(null)).toBe(false);
    expect(isReleaseVariant('')).toBe(false);
  });
});

test('a runtime preparation refusal returns a structured error before device or artifact work', async () => {
  const error = {
    code: 'STIM_BAD_ARG',
    message: 'The selected runtime cannot prepare this endpoint.',
    remedy: 'Select an available endpoint.',
    lines: ['The requested endpoint is unavailable.'],
  };
  const h = harness({
    json: true,
    runtimePlan: androidProcessRuntime(async () => ({ ok: false, error })),
  });
  const result = await h.run();
  expect(result).toMatchObject({
    ok: false,
    error: { code: error.code, message: error.message, remedy: error.remedy },
  });
  expect(h.stdout).toHaveLength(1);
  expect(JSON.parse(h.stdout[0]!)).toMatchObject({ code: error.code, message: error.message, remedy: error.remedy });
  expect(h.stderr.join('\n')).toContain(error.lines[0]);
  expect(h.calls.ensureDevice).toEqual([]);
  expect(h.calls.booted).toEqual([]);
  expect(h.calls.fingerprint).toEqual([]);
  expect(h.calls.build).toEqual([]);
  expect(h.calls.install).toEqual([]);
  expect(h.calls.launch).toEqual([]);
  expect(h.calls.launchRelease).toEqual([]);
});

test('a process runtime preserves Debug compilation, cache identity and signer policy without Metro', async () => {
  const h = harness({
    json: true,
    variant: 'productionDebug',
    runtimePlan: androidProcessRuntime(async () => ({ ok: true, prepared: { metroPort: null } })),
    resolveMetro: never('the Metro probe'),
    startServer: never('the dev server start'),
    warmMetro: never('Metro warmup'),
    verifyLaunched: never('bundle readiness'),
    launch: never('Metro launch routing'),
  });
  const result = await h.run();
  expect(result.ok).toBe(true);
  expect(h.calls.build[0]?.variant).toBe('productionDebug');
  expect(h.calls.resolveCached[0]?.[1]).toBe(`${FINGERPRINT}-productiondebug-sim`);
  expect(h.calls.install[0]?.allowUninstall).toBe(false);
  expect(h.calls.launchRelease[0]?.packageName).toBe('com.example.app');
  expect(h.calls.verifyRelease).toHaveLength(1);
  expect(result.facts).toMatchObject({ variant: 'productionDebug', metroPort: null, launched: true });
});

test('a native process launch without --variant labels the verify line debug', async () => {
  const h = harness({
    variant: null,
    runtimePlan: androidProcessRuntime(async () => ({ ok: true, prepared: { metroPort: null } })),
    resolveMetro: never('the Metro probe'),
    startServer: never('the dev server start'),
    warmMetro: never('Metro warmup'),
    verifyLaunched: never('bundle readiness'),
    launch: never('Metro launch routing'),
  });
  await h.run();
  expect(labelled(h.stderr, 'verify')[0]).toMatch(/\(debug: no bundle fetch to observe\)/);
});

describe('release skips Metro entirely', () => {
  test('no gate, no reservation needed, no port wiring, plain am start', async () => {
    const h = harness({
      variant: 'productionRelease',
      resolveMetro: never('the metro probe'),
      startServer: never('the dev server start'),
      ensureDevice: async () => ({ avdName: 'stim-app-412', consolePort: 5584, owned: true, created: true }),
    });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(h.calls.metro.length).toBe(0);
    expect(labelled(h.stderr, 'metro')[0]).toMatch(/skipped \(productionRelease: the JS bundle is embedded/);
    expect(h.calls.launch.length).toBe(0);
    expect(h.calls.launchRelease[0]?.packageName).toBe('com.example.app');
    expect(labelled(h.stderr, 'wired').length).toBe(0);
    expect(h.calls.verify.length).toBe(0);
    expect(h.calls.verifyRelease.length).toBe(1);
    expect(labelled(h.stderr, 'verify')[0]).toMatch(/process alive/);
    expect(h.calls.logStarts.length).toBe(1);
  });

  test('a workspace with NO Metro reservation still runs a release build', async () => {
    upsertProject(root, { metroPort: undefined });
    const h = harness({ variant: 'productionRelease', resolveMetro: never('the metro probe') });
    const result = await h.run();
    expect(result.ok).toBe(true);
  });

  test('the payload says metroPort null, variant productionRelease, launched true', async () => {
    const h = harness({ json: true, variant: 'productionRelease' });
    const result = await h.run();
    assert(result.facts);
    expect(result.facts.variant).toBe('productionRelease');
    expect(result.facts.metroPort).toBe(null);
    expect(result.facts.launched).toBe(true);
    expect(result.facts.debugHttpHost).toBe(null);
    expect(result.facts.devClientUrl).toBe(null);
    expect(h.calls.resolveCached[0]?.[1]).toBe(`${FINGERPRINT}-productionrelease-sim`);
    expect(h.stdout).toHaveLength(1);
    expect(labelled(h.stderr, 'agent-device')[0]).toContain(
      'stim agent-device open com.example.app --platform android',
    );
  });

  test('the outcome line names the variant instead of a port nothing used', async () => {
    const h = harness({ variant: 'productionRelease', slot: 'qa' });
    await h.run();
    expect(h.stdout[0]).toMatch(/productionRelease \(embedded JS, no Metro\)/);
    expect(h.stdout[0]).toContain(
      'stim agent-device open com.example.app --platform android --serial emulator-5584 --slot qa',
    );
  });

  test.each([false, true])('a dead app process fails the readiness check (ANR kill: %s)', async (anr) => {
    setExecutor(makeExecutor({ runFileQuiet: (_file, args) => (args.includes('date') ? String(Date.now()) : null) }));
    const read = vi
      .spyOn(crashDiagnostics, 'readAndroidAnrKill')
      .mockResolvedValue(
        anr ? { reason: 'failed to complete startup', pid: 6004, ts: Date.now(), deviceTs: Date.now() } : null,
      );
    onTestFinished(() => {
      read.mockRestore();
      resetExecutor();
    });
    const h = harness({
      variant: 'productionRelease',
      verifyReleaseLaunched: async () => ({ verified: false, reason: 'exited', waitedMs: 3000, pid: null }),
    });
    const result = await h.run();
    const text = h.stderr.join('\n');
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('STIM_LAUNCH_FAILED');
    expect(/FATAL: no com\.example\.app process/.test(text)).toBe(!anr);
    expect(text.includes('ANR reason: failed to complete startup')).toBe(anr);
    expect(text.includes('again once the load drops')).toBe(anr);
  });

  test('a failed release process probe stays unverified without claiming an exit', async () => {
    const h = harness({
      variant: 'productionRelease',
      verifyReleaseLaunched: async () => ({ verified: false, reason: 'probe-failed', waitedMs: 3000 }),
    });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(result.facts?.launched).toBe('unverified');
    expect(h.stderr.join('\n')).toMatch(/UNVERIFIED: the app process check failed/);
    expect(h.stderr.join('\n')).not.toMatch(/no com\.example\.app process/);
  });

  test('a release native crash overrides a still-live PID behind Android crash UI', async () => {
    const read = vi.spyOn(crashDiagnostics, 'captureNativeCrashes').mockResolvedValue([
      {
        src: 'device',
        level: 'fatal',
        event: 'native_crash',
        msg: 'Native crash: java.lang.IllegalStateException: release failed',
      },
    ]);
    try {
      const h = harness({
        variant: 'productionRelease',
        verifyReleaseLaunched: async () => ({ verified: true, waitedMs: 3000, pid: 44 }),
      });
      const result = await h.run();
      expect(result.ok).toBe(false);
      expect(result.error?.code).toBe('STIM_LAUNCH_FAILED');
      expect(h.stderr.join('\n')).toContain('FATAL: the app reported a native crash');
    } finally {
      read.mockRestore();
    }
  });

  test('the android.variant setting is the repo default, and the flag overrides it back to debug', async () => {
    writeConfigSetting({ scope: 'workspace', projectPath: root }, 'android.variant', 'productionRelease');
    const fromSetting = harness({ resolveMetro: never('the metro probe') });
    expect((await fromSetting.run()).ok).toBe(true);
    expect(fromSetting.calls.launchRelease.length).toBe(1);
    const overridden = harness({ variant: 'productionDebug' });
    expect((await overridden.run()).ok).toBe(true);
    expect(overridden.calls.launch.length).toBe(1);
    expect(overridden.calls.launchRelease.length).toBe(0);
  });

  test('a debug run never touches any release seam', async () => {
    const h = harness({
      swapApk: never('the APK swap'),
      launchRelease: never('the release launch'),
      verifyReleaseLaunched: never('the release process check'),
    });
    expect((await h.run()).ok).toBe(true);
  });
});

describe('a recorded build', () => {
  test('is refused before any build or install when no build was recorded', async () => {
    const h = harness({ variant: 'productionRelease', recordedBuild: true, build: never('the build') });
    const result = await h.run();
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('STIM_NO_RECORDED_BUILD');
    expect(h.calls.install).toHaveLength(0);
  });

  test('is installed as recorded, without a cache lookup, build or APK swap', async () => {
    const recorded = join(root, 'artifacts', 'android-abc', 'app.apk');
    mkdirSync(dirname(recorded), { recursive: true });
    writeFileSync(recorded, 'apk');
    recordBuild(root, recordedBuildKey({ platform: 'android', configuration: 'productionRelease' }), {
      appPath: recorded,
      bundleId: 'dev.fixture',
    });
    const h = harness({
      variant: 'productionRelease',
      recordedBuild: true,
      resolveCached: never('the cache lookup'),
      swapApk: never('the APK swap'),
      build: never('the build'),
      storeCached: never('storeBuild'),
    });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(h.calls.install[0]?.apkPath).toBe(recorded);
  });

  test('bound to an emulator the slot no longer records, refuses with STIM_DEVICE_LOST and installs nothing', async () => {
    setDevice(root, 'android', { avdName: 'stim-app-412', owned: true });
    const recorded = join(root, 'artifacts', 'android-abc', 'app.apk');
    mkdirSync(dirname(recorded), { recursive: true });
    writeFileSync(recorded, 'apk');
    const cache = { fingerprint: 'f1', key: 'f1-debug', hit: 'local' as const };
    const h = harness({
      recordedBuild: { appPath: recorded, bundleId: 'dev.fixture', builtAt: '', cache },
      expectedDevice: 'stim-other',
      ensureDevice: ensureOwnedDevice,
      ensureDeviceBooted: never('a boot'),
      build: never('the build'),
    });
    const result = await h.run();
    expect(result.ok).toBe(false);
    expect(result.error).toMatchObject({ code: 'STIM_DEVICE_LOST', remedy: expect.stringContaining('stim android') });
    expect(h.calls.install).toHaveLength(0);
    expect(getProject(root)?.platforms?.android).toMatchObject({ avdName: 'stim-app-412' });
  });

  test('that names its cache entry is recorded as a hit of that entry, not as a compile', async () => {
    const recorded = join(root, 'artifacts', 'android-abc', 'app.apk');
    mkdirSync(dirname(recorded), { recursive: true });
    writeFileSync(recorded, 'apk');
    const cache = { fingerprint: 'f1', key: 'f1-debug', hit: 'local' as const };
    const h = harness({
      recordedBuild: { appPath: recorded, bundleId: 'dev.fixture', builtAt: '', cache },
      resolveCached: never('the cache lookup'),
      build: never('the build'),
    });
    expect((await h.run()).ok).toBe(true);
    expect(readLastBuilds(readWorkspaceState(root)).android).toMatchObject({
      status: 'ok',
      cacheHit: 'local',
      fingerprint: 'f1',
    });
    expect(readWorkspaceLaunches(root).android?.artifact).toEqual({
      configuration: 'debug',
      fingerprint: 'f1',
      cacheKey: 'f1-debug',
      cacheHit: 'local',
    });
  });
});

describe('reviving the installed Android app', () => {
  async function reviveInstalled(kind: 'embedded-js' | 'process', installed: boolean) {
    const packageProbe = vi.spyOn(installedArtifact, 'androidPackageInstalled').mockResolvedValue(installed);
    try {
      const h = harness({
        installedApp: { appId: 'dev.installed', kind },
        expectedDevice: 'stim-app-412',
        build: never('a build'),
        install: never('an install'),
      });
      const result = await h.run();
      expect(packageProbe).toHaveBeenCalledWith('emulator-5584', 'dev.installed', expect.anything());
      expect(h.calls.fingerprint).toHaveLength(0);
      expect(h.calls.metro).toHaveLength(0);
      return { result, calls: h.calls };
    } finally {
      packageProbe.mockRestore();
    }
  }

  test.each(['embedded-js', 'process'] as const)('launches and verifies an installed %s app', async (kind) => {
    const { result } = await reviveInstalled(kind, true);
    expect(result).toMatchObject({
      ok: true,
      facts: { bundleId: 'dev.installed', launched: true, installSkipped: true, metroPort: null },
    });
    expect(readWorkspaceLaunches(root).android).toMatchObject({
      appId: 'dev.installed',
      metroPort: null,
      release: kind === 'embedded-js',
      avdName: 'stim-app-412',
      artifact: { configuration: kind === 'embedded-js' ? 'release' : 'debug' },
    });
    expect(readLastBuilds(readWorkspaceState(root)).android).toBeUndefined();
  });

  test('relaunches an installed process app with the extras the launch record held, and records them again', async () => {
    const launchExtras = { DevServerURL: 'http://localhost:8081' };
    const packageProbe = vi.spyOn(installedArtifact, 'androidPackageInstalled').mockResolvedValue(true);
    try {
      const h = harness({
        installedApp: { appId: 'dev.installed', kind: 'process', launchExtras },
        expectedDevice: 'stim-app-412',
        build: never('a build'),
        install: never('an install'),
      });
      expect(await h.run()).toMatchObject({ ok: true });
      expect(h.calls.launchRelease).toEqual([expect.objectContaining({ packageName: 'dev.installed', launchExtras })]);
      expect(readWorkspaceLaunches(root).android).toMatchObject({ runtime: 'process', launchExtras });
    } finally {
      packageProbe.mockRestore();
    }
  });

  test('uses the recorded non-foldable emulator after the workspace sets a foldable profile', async () => {
    const avdName = 'stim-app-412';
    const previousImage = `system-images;android-34;google_apis;${hostSystemImageArch()}`;
    const previousDevice = {
      avdName,
      owned: true,
      consolePort: 5584,
      systemImage: previousImage,
      deviceProfile: 'pixel_6',
    };
    setDevice(root, 'android', previousDevice);
    const packageProbe = vi.spyOn(installedArtifact, 'androidPackageInstalled').mockResolvedValue(true);
    try {
      const h = harness({
        installedApp: { appId: 'dev.installed', kind: 'process' },
        expectedDevice: avdName,
        remoteDevice: 'local',
        resolveSettingsFor: () => ({ android: { deviceProfile: 'pixel_fold' } }),
        listDeviceProfiles: () => ['pixel_6', 'pixel_fold'],
        listSystemImages: () => [{ api: 34, tag: 'google_apis', arch: hostSystemImageArch(), pkg: previousImage }],
        ensureImage: never('system image installation'),
        ensureDevice: async () => previousDevice,
        build: never('a build'),
        install: never('an install'),
      });
      expect(await h.run()).toMatchObject({
        ok: true,
        facts: { installSkipped: true, launched: true, avdName, deviceProfile: 'pixel_6' },
      });
      expect(getProject(root)?.platforms?.android).toMatchObject(previousDevice);
    } finally {
      packageProbe.mockRestore();
    }
  });

  test.each([{ missing: true }, { notOwned: true }] as const)(
    'refuses before fallback if the owned AVD stops resolving (%j)',
    async (resolved) => {
      const avdName = 'stim-app-412';
      const avds = join(root, 'avds');
      mkdirSync(join(avds, `${avdName}.avd`), { recursive: true });
      vi.stubEnv('ANDROID_AVD_HOME', avds);
      const resolveAvd = vi.spyOn(androidDevices, 'resolveOwnedAvdSerialAsync').mockResolvedValue(resolved);
      const create = vi.spyOn(androidDevices, 'createOwnedAvd').mockImplementation(never('AVD creation'));
      try {
        const assignment = { avdName, owned: true, consolePort: 5584 };
        setDevice(root, 'android', assignment);
        const h = harness({
          installedApp: { appId: 'dev.installed', kind: 'process' },
          expectedDevice: avdName,
          ensureDevice: ensureOwnedDevice,
          ensureDeviceBooted: never('a boot'),
          build: never('a build'),
        });
        expect(await h.run()).toMatchObject({ ok: false, error: { code: 'STIM_DEVICE_LOST' } });
        expect(resolveAvd).toHaveBeenCalledWith(avdName, { preferredSerial: 'emulator-5584' });
        expect(create).not.toHaveBeenCalled();
        expect(getProject(root)?.platforms?.android).toEqual(assignment);
      } finally {
        create.mockRestore();
        resolveAvd.mockRestore();
        vi.unstubAllEnvs();
      }
    },
  );

  test('an uninstalled package gives the native launch command', async () => {
    const { result, calls } = await reviveInstalled('process', false);
    expect(result).toMatchObject({
      ok: false,
      error: { code: 'STIM_NO_RECORDED_BUILD', remedy: expect.stringContaining('`stim android`') },
    });
    expect(calls.launchRelease).toHaveLength(0);
  });
});

describe('clean app state', () => {
  test('cleanAppState refuses to clean an emulator Stim does not own', async () => {
    const reset = vi.spyOn(androidDevices, 'resetAdoptedAvd').mockResolvedValue();
    try {
      const h = harness({
        cleanAppState: true,
        ensureDevice: async () => ({ avdName: 'Pixel_9', consolePort: 5584, owned: false }),
      });
      const result = await h.run();
      expect(result.ok).toBe(false);
      expect(result.error?.code).toBe('STIM_BAD_ARG');
      expect(reset).not.toHaveBeenCalled();
      expect(h.calls.install).toHaveLength(0);
    } finally {
      reset.mockRestore();
    }
  });

  test.each([true, false])(
    'cleanAppState=%s decides whether a run clears the app state of an emulator it does not adopt',
    async (cleanAppState) => {
      const reset = vi.spyOn(androidDevices, 'resetAdoptedAvd').mockResolvedValue();
      try {
        const h = harness({
          cleanAppState,
          ensureDevice: async () => ({ avdName: 'stim-app-412', consolePort: 5584, owned: true }),
        });
        expect((await h.run()).ok).toBe(true);
        expect(reset.mock.calls).toEqual(cleanAppState ? [['stim-app-412', 'emulator-5584', 'com.example.app']] : []);
        expect(h.calls.install).toHaveLength(1);
      } finally {
        reset.mockRestore();
      }
    },
  );
});

describe('the release APK swap', () => {
  const cached = '/cache/android/entry/app-production-release.apk';

  test.each(['success', 'cancel', 'device', 'install', 'throw'] as const)(
    'temporary APK ownership survives until use and releases on %s',
    async (outcome) => {
      const cache = join(root, 'cached.apk');
      const unrelated = join(root, 'unrelated.apk');
      writeFileSync(cache, 'cached bytes');
      writeFileSync(unrelated, 'unrelated bytes');
      let directory: string | undefined;
      const controller = new AbortController();
      const context = testContext({ signal: controller.signal });
      const h = harness({
        context,
        variant: 'productionRelease',
        resolveCached: () => cache,
        build: never('the build'),
        swapApk: async () => {
          directory = mkdtempSync(join(root, 'prepared-apk-'));
          const apkPath = join(directory, 'app.apk');
          writeFileSync(apkPath, 'prepared bytes');
          if (outcome === 'cancel') {
            const [claim] = readClaimSet(join(workspaceDir(root), 'native-run.lock')).live;
            assert(claim);
            requestNativeRunCancel(root, claim.claimId);
            controller.abort('SIGINT');
          }
          return { ok: true, apkPath, tmpDir: directory, hermes: true, durationMs: 1 };
        },
        ensureDeviceBooted: async () =>
          outcome === 'device'
            ? { failed: true, reason: 'fixture boot refused' }
            : { ok: true, serial: 'emulator-5584' },
        install: ({ apkPath }: InstallArgs = {}) => {
          assert(apkPath);
          expect(readFileSync(apkPath, 'utf8')).toBe('prepared bytes');
          if (outcome === 'throw') throw new Error('fixture installer threw');
          return outcome === 'install' ? { failed: true, reason: 'fixture install refused' } : { ok: true, apkPath };
        },
      });
      const run = () =>
        withNativeBuildRun(context, root, { command: 'android', platform: 'android' }, () => h.run(), {
          write: () => {},
        });
      const completed = await run().then(
        (result) => ({ result, error: null }),
        (error: unknown) => ({ result: null, error }),
      );
      expect(completed.error).toEqual(outcome === 'throw' ? new Error('fixture installer threw') : null);
      expect(completed.result?.ok).toBe(outcome === 'throw' ? undefined : outcome === 'success');
      expect(completed.result?.error?.code === 'STIM_CANCELLED').toBe(outcome === 'cancel');
      assert(directory);
      expect(existsSync(directory)).toBe(false);
      expect(readFileSync(cache, 'utf8')).toBe('cached bytes');
      expect(readFileSync(unrelated, 'utf8')).toBe('unrelated bytes');
    },
  );

  test('a release cache hit re-packs: cached APK in, temp copy out, THAT copy installed', async () => {
    const h = harness({
      variant: 'productionRelease',
      resolveCached: (_platform: string, _key: string) => cached,
      build: never('the build'),
      prebuild: never('prebuild'),
      storeCached: never('storeBuild'),
    });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(h.calls.order.indexOf('swapApk')).toBeGreaterThan(h.calls.order.indexOf('resolveCached'));
    expect(h.calls.order.includes('build')).toBe(false);
    expect(h.calls.swapApk[0]?.cachedApkPath).toBe(cached);
    expect(h.calls.swapApk[0]?.keystore).toEqual({
      path: join(root, 'android', 'app', 'debug.keystore'),
      pass: 'pass:android',
      password: null,
    });
    expect(h.calls.install[0]?.apkPath).toBe(join(root, 'apk-swap', 'app-production-release.apk'));
    assert(result.facts);
    expect(result.facts.appPath).toBe(join(root, 'apk-swap', 'app-production-release.apk'));
    expect(result.facts.cacheHit).toBe('local');
    expect(labelled(h.stderr, 'swap')[1]).toMatch(/hermes bytecode repacked \(store\), zipaligned and re-signed/);
    expect(existsSync(join(root, 'apk-swap'))).toBe(false);
  });

  test('android.keystore / android.keystorePassword reach the swap', async () => {
    writeConfigSetting({ scope: 'workspace', projectPath: root }, 'android.keystore', 'android/app/release.jks');
    writeConfigSetting({ scope: 'workspace', projectPath: root }, 'android.keystorePassword', 'env:MY_KS');
    const h = harness({ variant: 'productionRelease', resolveCached: () => cached, build: never('the build') });
    await h.run();
    expect(h.calls.swapApk[0]?.keystore).toEqual({
      path: join(root, 'android', 'app', 'release.jks'),
      pass: 'env:MY_KS',
      password: null,
    });
  });

  test('a committed android.keystore outside the repository is never used to re-sign', async () => {
    writeFileSync(join(root, '.stim.json'), JSON.stringify({ android: { keystore: '/etc/passwd' } }));
    const h = harness({
      variant: 'productionRelease',
      resolveCached: () => cached,
      swapApk: never('the APK swap'),
    });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(h.stderr.join('\n')).toMatch(
      /Could not use android\.keystore \/etc\/passwd from the committed \.stim\.json/,
    );
    expect(h.calls.build.length).toBe(1);
  });

  test('a debug cache hit never swaps', async () => {
    const h = harness({
      resolveCached: () => '/cache/app-debug.apk',
      build: never('the build'),
      swapApk: never('the APK swap'),
    });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(h.calls.install[0]?.apkPath).toBe('/cache/app-debug.apk');
  });

  test('a fresh release build needs no swap: it embedded THIS workspace JS already', async () => {
    const h = harness({ variant: 'productionRelease', swapApk: never('the APK swap') });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(h.calls.build[0]?.variant).toBe('productionRelease');
  });

  test("the gate's stored side is the ENTRY's manifest, read at the cache key this run hit", async () => {
    const h = harness({ variant: 'productionRelease', resolveCached: () => cached, build: never('the build') });
    await h.run();
    expect(h.calls.storedAssets[0]).toEqual(['android', `${FINGERPRINT}-productionrelease-sim`]);
    expect(h.calls.swapApk[0]?.storedAssets).toEqual(STORED_ASSETS);
    expect(h.calls.order.indexOf('storedAssets')).toBeLessThan(h.calls.order.indexOf('swapApk'));
  });

  test('a debug cache hit never reads an asset manifest', async () => {
    const h = harness({ resolveCached: () => '/cache/app-debug.apk', build: never('the build') });
    await h.run();
    expect(h.calls.storedAssets.length).toBe(0);
  });

  test('THE ASSET GATE: an asset difference falls back to a FULL build with a note naming it', async () => {
    const h = harness({
      variant: 'productionRelease',
      resolveCached: () => cached,
      swapApk: async () => ({
        assetMismatch: true,
        reason:
          'this workspace emits a different asset set than the cached build did (0 added, 1 changed, 0 removed; e.g. changed drawable-mdpi/logo.png)',
        assetDiff: {
          same: false,
          added: [],
          removed: [],
          changed: ['drawable-mdpi/logo.png'],
          example: 'drawable-mdpi/logo.png',
        },
      }),
    });
    const result = await h.run();
    expect(result.ok).toBe(true);
    const errs = h.stderr.join('\n');
    expect(errs).toMatch(/^  swap {8}/m);
    expect(errs).toMatch(/changed drawable-mdpi\/logo\.png/);
    expect(errs).toMatch(/building fresh instead/);
    expect(errs).toMatch(/an APK cannot be made to carry an asset AAPT did not package/);
    expect(h.calls.build.length).toBe(1);
    expect(h.calls.install[0]?.apkPath).toBe(
      join(root, 'android', 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk'),
    );
    assert(result.facts);
    expect(result.facts.cacheHit).toBe(false);
  });

  test('an entry with NO manifest never swaps, and the note says so without blaming AAPT', async () => {
    const swapApk = vi.fn<() => never>();
    const h = harness({
      variant: 'productionRelease',
      resolveCached: () => cached,
      storedAssets: () => null,
      swapApk,
    });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(swapApk).not.toHaveBeenCalled();
    const errs = h.stderr.join('\n');
    expect(errs).toMatch(/no asset list/);
    expect(errs).toMatch(/building fresh instead/);
    expect(errs).not.toMatch(/an APK cannot be made to carry an asset AAPT did not package/);
    expect(h.calls.build.length).toBe(1);
  });

  test('the fallback build REPLACES the entry that caused it -- otherwise the refusal repeats forever', async () => {
    const h = harness({
      variant: 'productionRelease',
      resolveCached: () => cached,
      swapApk: async () => ({ assetMismatch: true, reason: 'the sets differ', assetDiff: undefined }),
    });
    await h.run();
    expect(h.calls.storeCached[0]?.[3]).toEqual({
      overwrite: true,
      inputs: { schema: FINGERPRINT_SCHEMA, hash: FINGERPRINT, inputs: [] },
      assetManifest: CAPTURED_ASSETS,
    });
  });

  test('a swap FAILURE replaces the entry the same way a refusal does', async () => {
    const h = harness({
      variant: 'productionRelease',
      resolveCached: () => cached,
      swapApk: async () => ({ failed: true, step: 'zipalign', reason: 'zipalign blew up', lastLines: [] }),
    });
    await h.run();
    expect((h.calls.storeCached[0]?.[3] as { overwrite?: boolean })?.overwrite).toBe(true);
  });

  test('a release build with no fallback stores WITHOUT overwriting, and carries its captured manifest', async () => {
    const h = harness({ variant: 'productionRelease', swapApk: never('the APK swap') });
    await h.run();
    expect(h.calls.captureAssets[0]).toEqual([
      root,
      { variant: 'productionRelease', layout: expect.objectContaining({ module: ':app', custom: false }) },
    ]);
    expect(h.calls.storeCached[0]?.[3]).toEqual({
      overwrite: false,
      inputs: { schema: FINGERPRINT_SCHEMA, hash: FINGERPRINT, inputs: [] },
      assetManifest: CAPTURED_ASSETS,
    });
  });

  test('a DEBUG build captures no manifest: it never ran the bundle task', async () => {
    const h = harness({ captureAssets: never('the asset capture') });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(h.calls.storeCached[0]?.[3]).toEqual({
      overwrite: false,
      inputs: { schema: FINGERPRINT_SCHEMA, hash: FINGERPRINT, inputs: [] },
      assetManifest: null,
    });
  });

  test('a swap failure falls back to a full build too -- stale JS is never installed', async () => {
    const h = harness({
      variant: 'productionRelease',
      resolveCached: () => cached,
      swapApk: async () => ({
        failed: true,
        step: 'apksigner',
        reason: 'apksigner sign failed: keystore password was incorrect',
        lastLines: [],
      }),
    });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(h.stderr.join('\n')).toMatch(/failed at apksigner/);
    expect(h.stderr.join('\n')).toMatch(/carries its builder's JS; it is never installed after a failed swap/);
    expect(h.calls.build.length).toBe(1);
    assert(result.facts);
    expect(result.facts.cacheHit).toBe(false);
  });
});

describe('installing a re-signed release APK', () => {
  test('a release run opts into the uninstall-and-retry; a debug run never does', async () => {
    const release = harness({ variant: 'productionRelease' });
    await release.run();
    expect(release.calls.install[0]?.allowUninstall).toBe(true);
    expect(release.calls.install[0]?.packageName).toBe('com.example.app');

    const debug = harness({});
    await debug.run();
    expect(debug.calls.install[0]?.allowUninstall).toBe(false);
  });

  test('the uninstall note reaches stderr and the build log, so the lost data is never silent', async () => {
    const h = harness({
      variant: 'productionRelease',
      install: (args: InstallArgs = {}) => ({
        ok: true,
        apkPath: args.apkPath ?? '',
        uninstalled: true,
        note: 'com.example.app was already installed with a different signer, so it was uninstalled (its data went with it) before this APK could be installed',
      }),
    });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(labelled(h.stderr, 'install').some((l) => /different signer/.test(l))).toBe(true);
    const log = parseNdjsonText(readFileSync(join(workspaceLogsDir(root), 'build-android.ndjson'), 'utf-8'));
    expect(log.some((r) => r.event === 'install_uninstalled_first')).toBe(true);
  });
});

describe('re-fingerprint after prebuild', () => {
  const COLD = 'cccccc1111';
  const WARM = 'wwwwww2222';

  function shifting() {
    let call = 0;
    return async () => androidFingerprint(call++ === 0 ? COLD : WARM, { native: 'generated' });
  }

  function cngProject() {
    rmSync(join(root, 'android'), { recursive: true, force: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'app', dependencies: { expo: '54.0.0' } }));
    writeFileSync(
      join(root, 'app.json'),
      JSON.stringify({ expo: { name: 'app', android: { package: 'com.example.app' } } }),
    );
  }

  test('the store key is the key the NEXT run looks up across a prebuild boundary', async () => {
    cngProject();
    const cold = harness({ fingerprint: shifting() });
    const result = await cold.run();
    expect(result.ok).toBe(true);
    expect(cold.calls.prebuild.length).toBe(1);
    const [, storedKey] = cold.calls.storeCached[0] ?? [];
    const [, lookedUp] = cold.calls.resolveCached[0] ?? [];
    expect(String(lookedUp)).toMatch(new RegExp(`^${COLD}`));
    expect(String(storedKey)).toMatch(new RegExp(`^${WARM}`));

    mkdirSync(join(root, 'android', 'app'), { recursive: true });
    const warm = harness({ fingerprint: async () => androidFingerprint(WARM, { native: 'generated' }) });
    await warm.run();
    expect(warm.calls.resolveCached[0]?.[1]).toBe(storedKey);
  });

  test('an existing CNG android/ is regenerated until a recorded prebuild matches the fingerprint', async () => {
    cngProject();
    mkdirSync(join(root, 'android', 'app'), { recursive: true });
    const stale = harness({ fingerprint: shifting() });
    expect((await stale.run()).ok).toBe(true);
    expect(stale.calls.prebuild.length).toBe(1);
    expect(readState().prebuild).toEqual({ android: { schema: FINGERPRINT_SCHEMA, hash: WARM } });
    expect(String(stale.calls.storeCached[0]?.[1])).toMatch(new RegExp(`^${WARM}`));

    const current = harness({
      fingerprint: async () => androidFingerprint(WARM, { native: 'generated' }),
      prebuild: never('prebuild'),
    });
    expect((await current.run()).ok).toBe(true);
  });

  test('a config change that renames the Android package is read from the regenerated android/ dir, not the stale one', async () => {
    cngProject();
    writeFileSync(join(root, 'app.json'), JSON.stringify({ expo: { name: 'app' } }));
    mkdirSync(join(root, 'android', 'app'), { recursive: true });
    writeFileSync(join(root, 'android', 'app', 'build.gradle'), 'android {\n  namespace "com.old.app"\n}\n');
    const h = harness({
      fingerprint: shifting(),
      prebuild: async () => {
        writeFileSync(join(root, 'android', 'app', 'build.gradle'), 'android {\n  namespace "com.new.app"\n}\n');
        return { ok: true, durationMs: 12000, nativeDir: join(root, 'android') };
      },
    });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(h.calls.install[0]?.packageName).toBe('com.new.app');
    expect(h.calls.launch[0]?.packageName).toBe('com.new.app');
  });

  test('the shift is one dim line naming both short hashes, and the payload reports what was stored', async () => {
    cngProject();
    const h = harness({ fingerprint: shifting() });
    const result = await h.run();
    const shift = h.stderr.find((line) => /fingerprint\s+\S+ -> /.test(line));
    assert(shift, 'expected a fingerprint shift line on stderr');
    expect(shift).toMatch(/cccccc\.\. -> wwwwww\.\./);
    expect(shift).toMatch(/after prebuild/);
    expect(result.facts?.fingerprint).toBe(WARM);
    expect(result.facts?.cacheKey).toBe(h.calls.storeCached[0]?.[1]);
    expect(readState().lastBuild.cacheKey).toBe(h.calls.storeCached[0]?.[1]);
  });

  test.each([false, true])('a post-shift hit preserves a prior shared-build wait: %s', async (waited) => {
    cngProject();
    let acquires = 0;
    const cachedApk = join(home, 'build-cache', 'android', `${WARM}-debug-sim`, 'app-debug.apk');
    const h = harness({
      fingerprint: shifting(),
      resolveCached: (_platform: string, key: string) => (key.startsWith(WARM) ? cachedApk : null),
      build: never('gradle'),
      storeCached: never('the store'),
      ...(waited
        ? {
            acquireLock: () =>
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
    });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(h.calls.prebuild.length).toBe(1);
    expect(h.calls.install[0]?.apkPath).toBe(cachedApk);
    expect(h.stderr.some((l) => /^  cache {7}hit wwwwww\.\. \(post-prebuild key\)$/.test(l))).toBe(true);
    expect(result.facts?.cacheHit).toBe('local');
    expect(result.facts?.fingerprint).toBe(WARM);
    expect(result.facts?.cacheKey).toBe(`${WARM}-debug-sim`);
    expect(result.facts?.waitedForBuild).toEqual(waited ? { pid: 41233, ms: 4000 } : null);
    expect(h.stderr.join('\n')).not.toMatch(/FAILED without an artifact|RETRY:/);
    expect(/waited 4s for \/w\/builder's build -> installed from cache/.test(h.stderr.join('\n'))).toBe(waited);
  });

  test('a post-shift hit on a release variant swaps the APK, gated on THAT entry manifest', async () => {
    cngProject();
    const cachedApk = join(home, 'build-cache', 'android', `${WARM}-productionrelease-sim`, 'app.apk');
    const h = harness({
      variant: 'productionRelease',
      resolveMetro: never('the metro probe'),
      fingerprint: shifting(),
      resolveCached: (_platform: string, key: string) => (key.startsWith(WARM) ? cachedApk : null),
      build: never('gradle'),
      storeCached: never('the store'),
    });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(h.calls.swapApk[0]?.cachedApkPath).toBe(cachedApk);
    expect(h.calls.storedAssets.at(-1)?.[1]).toBe(`${WARM}-productionrelease-sim`);
    expect(h.calls.install[0]?.apkPath).toBe(join(root, 'apk-swap', 'app-production-release.apk'));
  });

  test('a post-shift hit the asset gate REFUSES falls back to gradle and replaces the entry', async () => {
    cngProject();
    const cachedApk = join(home, 'build-cache', 'android', `${WARM}-productionrelease-sim`, 'app.apk');
    const h = harness({
      variant: 'productionRelease',
      resolveMetro: never('the metro probe'),
      fingerprint: shifting(),
      resolveCached: (_platform: string, key: string) => (key.startsWith(WARM) ? cachedApk : null),
      swapApk: async () => ({
        ok: false,
        assetMismatch: true,
        reason: 'the cached APK was built with a different asset set',
        assetDiff: { added: ['drawable-mdpi/new.png'], removed: [], changed: [] },
      }),
    });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(h.calls.build.length).toBe(1);
    const [, key, , opts] = h.calls.storeCached[0] ?? [];
    expect(key).toBe(`${WARM}-productionrelease-sim`);
    expect((opts as { overwrite?: boolean }).overwrite).toBe(true);
  });

  test('a post-shift MISS builds and stores under the new key', async () => {
    cngProject();
    const lookedUp: string[] = [];
    const h = harness({
      fingerprint: shifting(),
      resolveCached: (_platform: string, key: string) => {
        lookedUp.push(key);
        return null;
      },
    });
    await h.run();
    expect(lookedUp.length).toBe(2);
    expect(lookedUp[1]).toBe(`${WARM}-debug-sim`);
    expect(h.calls.build.length).toBe(1);
    expect(h.calls.storeCached[0]?.[1]).toBe(`${WARM}-debug-sim`);
  });

  test('a Gradle build re-fingerprints once and prints no shift line when the tree is stable', async () => {
    const h = harness();
    await h.run();
    expect(h.calls.fingerprint.length).toBe(2);
    expect(h.stderr.some((line) => /fingerprint\s+\S+ -> /.test(line))).toBe(false);
    expect(h.calls.storeCached[0]?.[1]).toBe(h.calls.resolveCached[0]?.[1]);
    expect(h.calls.resolveCached.length).toBe(1);
  });
});

describe('re-fingerprint after Gradle', () => {
  const BEFORE_BUILD = 'before1111';
  const AFTER_BUILD = 'after2222';

  test('does not cache when a native dependency changes during Gradle', async () => {
    const manifest = join(root, 'node_modules', 'example', 'android', 'src', 'main', 'AndroidManifest.xml');
    mkdirSync(join(root, 'node_modules', 'example', 'android', 'src', 'main'), { recursive: true });
    writeFileSync(manifest, 'before');
    const configuredUploads: unknown[] = [];
    const fingerprint = async () => {
      const contents = readFileSync(manifest, 'utf8');
      return androidFingerprint(contents === 'before' ? BEFORE_BUILD : AFTER_BUILD, {
        inputs: [{ name: 'npm:example/android/src/main/AndroidManifest.xml', kind: 'file', hash: contents }],
      });
    };
    const h = harness({
      fingerprint,
      build: async () => {
        writeFileSync(manifest, 'after');
        return makeAndroidBuildSuccess({ apkPath: fakeApk(), durationMs: 161000, lastLines: [] });
      },
      resolveCacheProvider: () => ({ provider: './cache.cjs', options: {}, baseDir: root }),
      loadCacheProviderModule: async () => ({
        name: './cache.cjs',
        provider: { builds: { resolve: () => null, store: (input: unknown) => configuredUploads.push(input) } },
      }),
      loadProvider: async () => ({ provider: { easCli: '/fixture/eas' }, name: 'eas' }),
    });
    const result = await h.run();

    expect(result.ok).toBe(true);
    expect(h.calls.storeCached).toEqual([]);
    expect(configuredUploads).toEqual([]);
    expect(h.calls.uploadRemoteBuild).toEqual([]);
    expect(result.facts?.fingerprint).toBeNull();
    expect(result.facts?.cacheKey).toBeNull();
    expect(h.stderr.join('\n')).toContain(
      'npm:example/android/src/main/AndroidManifest.xml changed while the build ran',
    );
  });

  test.each([
    ['throws', async () => Promise.reject(new Error('fingerprint failed'))],
    ['returns no hash', async () => ({ uncertain: 'fingerprint unavailable' })],
  ])('does not cache when the post-Gradle fingerprint %s', async (_label, unavailableFingerprint) => {
    let fingerprintCalls = 0;
    const configuredUploads: unknown[] = [];
    const h = harness({
      fingerprint: async () => {
        if (fingerprintCalls++ === 0) return androidFingerprint(BEFORE_BUILD);
        return unavailableFingerprint();
      },
      resolveCacheProvider: () => ({ provider: './cache.cjs', options: {}, baseDir: root }),
      loadCacheProviderModule: async () => ({
        name: './cache.cjs',
        provider: { builds: { resolve: () => null, store: (input: unknown) => configuredUploads.push(input) } },
      }),
      loadProvider: async () => ({ provider: { easCli: '/fixture/eas' }, name: 'eas' }),
    });

    const result = await h.run();

    expect(result.ok).toBe(true);
    expect(h.calls.storeCached).toEqual([]);
    expect(configuredUploads).toEqual([]);
    expect(h.calls.uploadRemoteBuild).toEqual([]);
    expect(result.facts?.fingerprint).toBeNull();
    expect(result.facts?.cacheKey).toBeNull();
    expect(readState().lastBuild.fingerprint).toBeNull();
    expect(readState().lastBuild.cacheKey).toBeNull();
    expect(h.stderr.some((line) => /installed but not cached/.test(line))).toBe(true);
  });

  test('an app config edited during Gradle stores nothing and installs what was built', async () => {
    const config = join(root, 'app.config.ts');
    writeFileSync(config, 'portrait');
    const configuredUploads: unknown[] = [];
    const apk = fakeApk();
    const h = harness({
      planPrebuildFor: () => 'generate',
      fingerprint: async () => {
        const contents = readFileSync(config, 'utf8');
        return androidFingerprint(contents === 'portrait' ? BEFORE_BUILD : AFTER_BUILD, {
          inputs: [{ name: 'config', kind: 'config', hash: contents }],
        });
      },
      build: async () => {
        writeFileSync(config, 'landscape');
        return makeAndroidBuildSuccess({ apkPath: apk, durationMs: 161000, lastLines: [] });
      },
      resolveCacheProvider: () => ({ provider: './cache.cjs', options: {}, baseDir: root }),
      loadCacheProviderModule: async () => ({
        name: './cache.cjs',
        provider: { builds: { resolve: () => null, store: (input: unknown) => configuredUploads.push(input) } },
      }),
      loadProvider: async () => ({ provider: { easCli: '/fixture/eas' }, name: 'eas' }),
    });

    const result = await h.run();

    expect(result.ok).toBe(true);
    expect(h.calls.storeCached).toEqual([]);
    expect(configuredUploads).toEqual([]);
    expect(h.calls.uploadRemoteBuild).toEqual([]);
    expect(result.facts?.fingerprint).toBeNull();
    expect(result.facts?.cacheKey).toBeNull();
    expect(readState().lastBuild.cacheKey).toBeNull();
    expect(readState().prebuild).toEqual({ android: { schema: FINGERPRINT_SCHEMA, hash: BEFORE_BUILD } });
    expect(h.calls.install[0]?.apkPath).toBe(apk);
    expect(h.stderr.some((line) => /config changed while the build ran/.test(line))).toBe(true);
  });

  test('an app config edited during prebuild skips the late lookup and the store', async () => {
    const config = join(root, 'app.config.ts');
    writeFileSync(config, 'portrait');
    const cachedApk = fakeApk();
    const h = harness({
      planPrebuildFor: () => 'generate',
      fingerprint: async () => {
        const contents = readFileSync(config, 'utf8');
        return androidFingerprint(contents === 'portrait' ? BEFORE_BUILD : AFTER_BUILD, {
          inputs: [{ name: 'config', kind: 'config', hash: contents }],
        });
      },
      prebuild: async () => {
        writeFileSync(config, 'landscape');
        return { ok: true, durationMs: 1000 };
      },
      resolveCached: (_platform: string, key: string) => (key.startsWith(AFTER_BUILD) ? cachedApk : null),
    });

    const result = await h.run();

    expect(result.ok).toBe(true);
    expect(result.facts?.cacheHit).not.toBe('local');
    expect(h.calls.resolveCached.some(([, key]) => String(key).startsWith(AFTER_BUILD))).toBe(false);
    expect(h.calls.storeCached).toEqual([]);
    expect(result.facts?.cacheKey).toBeNull();
    expect(readState().prebuild).toEqual({ android: null });
    expect(h.stderr.some((line) => /config changed while the build ran/.test(line))).toBe(true);
  });

  test('the package prebuild writes into app.json is stored under the post-prebuild key', async () => {
    const config = join(root, 'app.json');
    writeFileSync(config, JSON.stringify({ name: 'app' }));
    const h = harness({
      planPrebuildFor: () => 'generate',
      fingerprint: async () => {
        const contents = readFileSync(config, 'utf8');
        return androidFingerprint(contents.includes('package') ? AFTER_BUILD : BEFORE_BUILD, {
          inputs: [{ name: 'config', kind: 'config', hash: contents }],
          config: JSON.parse(contents),
        });
      },
      prebuild: async () => {
        writeFileSync(config, JSON.stringify({ android: { package: 'com.anonymous.app' }, name: 'app' }));
        return { ok: true, durationMs: 1000 };
      },
    });

    const result = await h.run();

    expect(h.calls.storeCached[0]?.[1]).toBe(`${AFTER_BUILD}-debug-sim`);
    expect(result.facts?.cacheKey).toBe(`${AFTER_BUILD}-debug-sim`);
    expect(readState().prebuild).toEqual({ android: { schema: FINGERPRINT_SCHEMA, hash: AFTER_BUILD } });
  });
});

test('a first miss lists untracked files under the native dirs and points at .fingerprintignore', async () => {
  const asked: unknown[] = [];
  const h = harness({
    untracked: (args: unknown) => {
      asked.push(args);
      return ['android/local.properties', 'ios/scratch.txt'];
    },
  });
  await h.run();
  expect(asked).toEqual([{ projectRoot: root }]);
  const line = h.stderr.find((l) => l.includes('untracked'));
  assert(line, 'expected the untracked-files note on stderr');
  expect(line).toMatch(/android\/local\.properties, ios\/scratch\.txt/);
  expect(line).toMatch(/\.fingerprintignore/);
});

describe('launch verification: bundling vs unverified', () => {
  test('a request that arrived reports launched: "bundling" and prints no remedy list', async () => {
    const h = harness({
      verifyLaunched: async () => ({ verified: false, timedOut: true, requested: true, waitedMs: 20000, mode: null }),
    });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(result.facts?.launched).toBe('bundling');
    const text = h.stderr.join('\n');
    expect(text).toMatch(/BUNDLING: the app asked port 8082 for its bundle/);
    expect(text).not.toMatch(/DEVELOPMENT SERVERS picker/);
    const record = parseNdjsonText(readFileSync(join(workspaceLogsDir(root), 'build-android.ndjson'), 'utf-8')).find(
      (r) => r.event === 'launch_bundling',
    );
    assert(record, 'expected a launch_bundling record in the build log');
    expect(record.level).toBe('info');
  });

  test('no request at all is still "unverified", with the remedy list', async () => {
    const h = harness({
      verifyLaunched: async () => ({ verified: false, timedOut: true, waitedMs: 20000, mode: null }),
    });
    const result = await h.run();
    expect(result.facts?.launched).toBe('unverified');
    expect(h.stderr.join('\n')).not.toMatch(/DEVELOPMENT SERVERS picker/);
    expect(h.stderr.join('\n')).toMatch(/restart its process/);
  });

  test("verifyLaunch is told this workspace's port, which is what the device log is matched on", async () => {
    const h = harness();
    await h.run();
    expect(h.calls.verify[0]?.metroPort).toBe(8082);
  });
});

test('taking the build lock over from a dead holder says this run repeats its inputs', async () => {
  const h = harness({
    acquireLock: () => ({
      acquired: true as const,
      path: join(home, 'build-locks', 'android-k.lock'),
      lock: { pid: process.pid, projectRoot: root, startedAt: new Date().toISOString(), logFile: null },
      tookOver: {
        pid: 4242,
        projectRoot: '/w/other',
        startedAt: new Date(Date.now() - 60000).toISOString(),
        logFile: '/w/other/.stim/logs/build-android.ndjson',
      },
    }),
  });
  await h.run();
  const line = h.stderr.find((l) => l.includes('RETRY:'));
  assert(line, 'expected the takeover retry line on stderr');
  expect(line).toMatch(/pid 4242/);
  expect(line).toMatch(/SAME inputs/);
  expect(line).toMatch(/build-android\.ndjson/);
});

test('a new android collector waits for the previous one to exit before it is spawned', async () => {
  writeWorkspaceState(root, { collectors: { android: { pid: PREVIOUS_COLLECTOR_PID, startedAt: 'then' } } });
  const order: string[] = [];
  let liveChecks = 0;
  const pid = await startCollector({
    root,
    serial: 'emulator-5584',
    packageName: 'com.example.app',
    startStream: async () => {
      order.push('start');
      return { streamId: 'stream-1' };
    },
    kill: (target: number, signal: NodeJS.Signals) => {
      order.push(`kill ${target} ${signal}`);
      return true;
    },
    alive: () => {
      liveChecks += 1;
      order.push('alive');
      return liveChecks < 3;
    },
    verify: () => ({ status: 'ours' as const }),
    sleep: async () => {},
    out: () => {},
  });
  expect(pid).toBe('stream-1');
  expect(order[0]).toBe(`kill ${PREVIOUS_COLLECTOR_PID} SIGTERM`);
  expect(order.at(-1)).toBe('start');
  expect(order).toContain('alive');
});

test('nothing recorded means nothing to wait for: the collector starts immediately', async () => {
  const order: string[] = [];
  await startCollector({
    root,
    serial: 'emulator-5584',
    packageName: 'com.example.app',
    startStream: async () => {
      order.push('start');
      return { streamId: 'stream-2' };
    },
    kill: () => true,
    alive: () => {
      order.push('alive');
      return true;
    },
    sleep: async () => {},
    out: () => {},
  });
  expect(order).toEqual(['start']);
});

describe('the project cache provider', () => {
  const providerConfig = () => ({ provider: './cache.cjs', options: { bucket: 'mobile' }, baseDir: root });

  function downloadedApk() {
    const dir = join(root, 'provider-download');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, 'app-debug.apk');
    writeFileSync(path, 'binary');
    return path;
  }

  function providerOptions(builds: Record<string, unknown>, extra: Record<string, unknown> = {}) {
    return {
      resolveCacheProvider: () => providerConfig(),
      loadCacheProviderModule: async () => ({ name: './cache.cjs', provider: { builds } }),
      ...extra,
    };
  }

  test('no configured provider never loads one', async () => {
    let loads = 0;
    const h = harness({
      loadCacheProviderModule: async () => {
        loads += 1;
        return { none: true };
      },
    });

    expect((await h.run()).ok).toBe(true);
    expect(loads).toBe(0);
    expect(h.stderr.join('\n')).not.toMatch(/provider/);
  });

  test('a local hit does not load either second tier', async () => {
    let loads = 0;
    const h = harness({
      resolveCached: () => join(home, 'build-cache', 'android', CACHE_KEY, 'app-debug.apk'),
      build: never('the build'),
      storeCached: never('storeBuild'),
      resolveCacheProvider: () => providerConfig(),
      loadCacheProviderModule: async () => {
        loads += 1;
        return { name: './cache.cjs', provider: { builds: { resolve: () => null, store: () => {} } } };
      },
    });

    expect((await h.run()).ok).toBe(true);
    expect(loads).toBe(0);
    expect(h.calls.loadProvider.length).toBe(0);
  });

  test('local, project provider, Expo provider, build lock, build is the order', async () => {
    const timeline: string[] = [];
    const h = harness(
      providerOptions(
        {
          resolve: () => {
            timeline.push('project provider');
            return null;
          },
          store: () => {},
        },
        {
          resolveCached: () => {
            timeline.push('local');
            return null;
          },
          loadProvider: async () => {
            timeline.push('expo provider');
            return { provider: { easCli: '/fixture/eas' }, name: 'eas' };
          },
          acquireLock: () => {
            timeline.push('build lock');
            return {
              acquired: true as const,
              path: join(home, 'build-locks', 'android-k.lock'),
              lock: {
                pid: process.pid,
                projectRoot: root,
                startedAt: new Date().toISOString(),
                logFile: join(home, 'build-locks', 'android-k.log'),
              },
            };
          },
        },
      ),
    );

    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(timeline).toEqual(['local', 'project provider', 'expo provider', 'build lock']);
    expect(h.calls.build.length).toBe(1);
  });

  test('a provider hit installs the locally stored artifact without building', async () => {
    const artifact = downloadedApk();
    const h = harness(
      providerOptions({
        resolve: (input: { platform: string; key: string }) => {
          expect(input).toMatchObject({ platform: 'android', key: CACHE_KEY });
          return artifact;
        },
        store: () => {},
      }),
    );

    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(result.facts?.cacheHit).toBe('remote');
    expect(h.calls.build.length).toBe(0);
    expect(h.calls.loadProvider.length).toBe(0);
    expect(h.calls.storeCached[0]?.[2]).toBe(artifact);
    expect(labelled(h.stderr, 'cache')[0]).toMatch(/provider hit \(\.\/cache\.cjs\) -> stored locally/);
    expect(h.stdout.join('\n')).toMatch(/cache hit from \.\/cache\.cjs/);
    expect(h.stdout.join('\n')).not.toMatch(/from the remote cache/);
  });

  test('a bare React Native project uses the provider without reading Expo config', async () => {
    const artifact = downloadedApk();
    const h = harness(providerOptions({ resolve: () => artifact, store: () => {} }));

    expect((await h.run()).ok).toBe(true);
    expect(h.calls.loadProvider.length).toBe(0);
  });

  test('a fresh build uploads to the provider and reports it', async () => {
    const uploads: unknown[] = [];
    const h = harness(
      providerOptions({
        resolve: () => null,
        store: (input: unknown) => {
          uploads.push(input);
        },
      }),
    );

    expect((await h.run()).ok).toBe(true);
    expect(uploads.length).toBe(1);
    expect(uploads[0]).toMatchObject({ platform: 'android', key: CACHE_KEY, overwrite: false });
    expect(labelled(h.stderr, 'cache').some((line) => line.includes('uploaded (./cache.cjs)'))).toBe(true);
  });

  test('an ABI-targeted build uses the key-based provider and skips the Expo provider', async () => {
    const abiKey = `${FINGERPRINT}-debug-sim-arm64-v8a`;
    const providerCalls: unknown[] = [];
    const h = harness(
      providerOptions(
        {
          resolve: (input: unknown) => {
            providerCalls.push(input);
            return null;
          },
          store: (input: unknown) => {
            providerCalls.push(input);
          },
        },
        {
          ensureDevice: async () => ({
            avdName: 'stim-app-412',
            consolePort: 5584,
            owned: true,
            systemImage: 'system-images;android-36;google_apis;arm64-v8a',
          }),
          loadProvider: never('the Expo build cache provider'),
        },
      ),
    );

    expect((await h.run()).ok).toBe(true);
    expect(providerCalls).toHaveLength(2);
    expect(providerCalls[0]).toMatchObject({ platform: 'android', key: abiKey });
    expect(providerCalls[1]).toMatchObject({ platform: 'android', key: abiKey });
  });

  test('provider read and upload failures keep the build successful', async () => {
    const h = harness(
      providerOptions({
        resolve: () => {
          throw new Error('unauthorized');
        },
        store: () => {
          throw new Error('upload denied');
        },
      }),
    );

    expect((await h.run()).ok).toBe(true);
    expect(h.stderr.join('\n')).toMatch(/\.\/cache\.cjs could not be used: unauthorized; building instead/);
    expect(h.stderr.join('\n')).toMatch(/\.\/cache\.cjs upload failed: upload denied/);
  });

  test('--no-build-cache skips the provider read and still uploads', async () => {
    const uploads: unknown[] = [];
    const h = harness(
      providerOptions(
        {
          resolve: never('the provider read'),
          store: (input: unknown) => {
            uploads.push(input);
          },
        },
        { useBuildCache: false },
      ),
    );

    expect((await h.run()).ok).toBe(true);
    expect(uploads.length).toBe(1);
    expect(uploads[0]).toMatchObject({ overwrite: true });
  });
});

async function parseDeviceOption(args: string[]): Promise<unknown> {
  let parsed: Record<string, unknown> = {};
  await runCli({ ...androidCommand, run: ({ options }) => void (parsed = options) }, args, { version: '0.0.0' });
  return parsed.device;
}

describe('--device (a physical Android device)', () => {
  const CONNECTED = {
    emulators: [],
    physical: [{ serial: 'RFCR7081Q9L' }],
    unhealthy: [],
  };

  function physicalHarness(overrides: Record<string, unknown> = {}) {
    return harness({
      device: true,
      listDevices: async () => CONNECTED,
      deviceModel: async () => 'SM-G996W',
      isEmulatorDevice: async () => false,
      checkCapacity: never('the device-capacity check'),
      ensureDevice: never('the owned-device path'),
      ensureDeviceBooted: never('the emulator boot'),
      resolveAvdSerial: never('AVD resolution for a physical device'),
      ...overrides,
    });
  }

  test('the CLI parser accepts --device bare and with a serial', async () => {
    expect(await parseDeviceOption(['--device'])).toBe(true);
    expect(await parseDeviceOption(['--device', 'RFCR7081Q9L'])).toBe('RFCR7081Q9L');
    expect(await parseDeviceOption([])).toBeUndefined();
  });

  test.each([true, false])('only a physical run clears its slot launch: %s', async (physical) => {
    const clearLaunch = vi.fn<(root: string, platform: string, slot?: string) => Promise<void>>(async () => {});
    const h = physical ? physicalHarness({ slot: 'qa', clearLaunch }) : harness({ slot: 'qa', clearLaunch });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(clearLaunch.mock.calls).toEqual(physical ? [[root, 'android', 'qa']] : []);
  });

  test('a physical run installs and launches on the resolved serial', async () => {
    const h = physicalHarness();
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(h.calls.install[0]?.serial).toBe('RFCR7081Q9L');
    expect(h.calls.launch[0]?.serial).toBe('RFCR7081Q9L');
    expect(h.calls.verify[0]?.timeoutMs).toBe(20000);
    expect(h.stdout.join('\n')).not.toContain('stim agent-device open');
  });

  test('a physical Debug run builds for the device primary ABI', async () => {
    const serials: string[] = [];
    const h = physicalHarness({
      deviceAbi: async (serial: string) => {
        serials.push(serial);
        return 'arm64-v8a';
      },
    });

    expect((await h.run()).ok).toBe(true);
    expect(serials).toEqual(['RFCR7081Q9L']);
    expect(h.calls.build[0]?.abi).toBe('arm64-v8a');
    expect(h.calls.resolveCached[0]).toEqual(['android', `${FINGERPRINT}-debug-sim-arm64-v8a`]);
  });

  test('a physical Debug run stays universal when the device ABI is unknown', async () => {
    const h = physicalHarness({ deviceAbi: () => null });

    expect((await h.run()).ok).toBe(true);
    expect(h.calls.build[0]?.abi).toBeNull();
    expect(h.calls.resolveCached[0]).toEqual(['android', CACHE_KEY]);
  });

  test('a physical Release run stays universal without querying the device ABI', async () => {
    const h = physicalHarness({
      variant: 'release',
      deviceAbi: never('the device ABI'),
    });

    expect((await h.run()).ok).toBe(true);
    expect(h.calls.build[0]?.abi).toBeNull();
    expect(h.calls.resolveCached[0]).toEqual(['android', `${FINGERPRINT}-release-sim`]);
  });

  test('a live physical-device error recommends stim reload', async () => {
    const h = physicalHarness({
      verifyLaunched: async () => ({
        verified: true,
        processAlive: true,
        errors: [{ src: 'client', msg: 'a redbox from the app' }],
      }),
    });
    await h.run();
    const text = h.stderr.join('\n');
    expect(text).toContain('run `stim reload android`');
    expect(text).not.toContain('agent-device snapshot');
  });

  test('a physical run launches against localhost, not the emulator loopback', async () => {
    const h = physicalHarness();
    await h.run();
    expect(h.calls.launch[0]?.physical).toBe(true);
  });

  test('an emulator run still launches against the emulator loopback', async () => {
    const h = harness();
    await h.run();
    expect(h.calls.launch[0]?.physical).toBeFalsy();
  });

  test('a physical run honours an explicit serial', async () => {
    const h = physicalHarness({
      device: 'RFCR7081Q9L',
      listDevices: async () => ({
        emulators: [],
        physical: [{ serial: 'OTHER' }, { serial: 'RFCR7081Q9L' }],
        unhealthy: [],
      }),
    });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(h.calls.install[0]?.serial).toBe('RFCR7081Q9L');
  });

  test('a physical run refuses with the resolver error and remedy when no device is connected', async () => {
    const h = physicalHarness({
      listDevices: async () => ({ emulators: [], physical: [], unhealthy: [] }),
    });
    const result = await h.run();
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe(NO_DEVICE);
    expect(result.error?.message).toMatch(/No physical Android device is connected/);
    expect(result.error?.remedy).toMatch(/USB debugging/);
  });

  test('a physical run records no device in the global config, so gc and stop cannot reach it', async () => {
    const h = physicalHarness();
    await h.run();
    expect(loadConfig()?.projects?.[root]?.platforms?.android).toBeUndefined();
  });

  test('--device and --remote together are refused before any build work', async () => {
    const h = harness({
      device: true,
      remoteDevice: 'proxy',
      listDevices: async () => CONNECTED,
      deviceModel: async () => 'SM-G996W',
      isEmulatorDevice: async () => false,
      fingerprint: never('the fingerprint'),
      resolveRemoteDeviceContext: never('the remote session'),
    });
    const result = await h.run();
    expect(result.ok).toBe(false);
    expect(result.error?.message).toMatch(/--device.*--remote|--remote.*--device/);
  });

  test('the summary names the device model and marks it physical', async () => {
    const h = physicalHarness();
    await h.run();
    expect(labelled(h.stdout.join('\n').split('\n'), 'device').join(' ')).toMatch(/SM-G996W.*RFCR7081Q9L/);
  });
});

describe('--device refusals found in review', () => {
  const CONNECTED2 = { emulators: [], physical: [{ serial: 'RFCR7081Q9L' }], unhealthy: [] };

  test('an empty --device value is refused, never silently run on the emulator', async () => {
    const h = harness({
      device: '',
      listDevices: async () => CONNECTED2,
      deviceModel: async () => 'SM-G996W',
      isEmulatorDevice: async () => false,
      checkCapacity: never('the device-capacity check'),
      ensureDevice: never('the owned-device path'),
      ensureDeviceBooted: never('the emulator boot'),
    });
    const result = await h.run();
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('STIM_BAD_ARG');
    expect(result.error?.message).toMatch(/--device/);
  });

  test.each([
    { setting: 'proxy', remoteDevice: undefined },
    { setting: 'auto', remoteDevice: undefined },
    { setting: 'mini', remoteDevice: undefined },
    { setting: 'auto', remoteDevice: 'local' },
  ])('--device with --remote $remoteDevice wins over android.remote $setting', async ({ setting, remoteDevice }) => {
    writeConfigSetting({ scope: 'machine' }, 'remote.machines', ['mini']);
    writeConfigSetting({ scope: 'machine' }, 'android.remote', setting);
    const h = harness({
      device: true,
      ...(remoteDevice ? { remoteDevice } : {}),
      listDevices: async () => CONNECTED2,
      deviceModel: async () => 'SM-G996W',
      isEmulatorDevice: async () => false,
      checkCapacity: never('the device-capacity check'),
      ensureDevice: never('the owned-device path'),
      ensureDeviceBooted: never('the emulator boot'),
      resolveRemoteDeviceContext: never('the remote session'),
      automaticDevicePlacement: never('automatic placement'),
      prepareHostedAndroid: never('hosting prepare'),
    });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(h.calls.install[0]?.serial).toBe('RFCR7081Q9L');
  });

  test('--device with an explicit --remote is a bad-argument refusal', async () => {
    const h = harness({
      device: true,
      remoteDevice: 'proxy',
      listDevices: async () => CONNECTED2,
      deviceModel: async () => 'SM-G996W',
      isEmulatorDevice: async () => false,
      fingerprint: never('the fingerprint'),
      resolveRemoteDeviceContext: never('the remote session'),
    });
    const result = await h.run();
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('STIM_BAD_ARG');
  });

  test('an emulator run records no phone reverse', async () => {
    const h = harness();
    await h.run();
    expect(existsSync(workspaceStateFile(root)) ? readState().phoneReverses : undefined).toBeUndefined();
  });

  test('a physical run records its Metro reverse, and no other serial, in the workspace state', async () => {
    const h = harness({
      device: true,
      listDevices: async () => CONNECTED2,
      deviceModel: async () => 'SM-G996W',
      isEmulatorDevice: async () => false,
      checkCapacity: never('the device-capacity check'),
      ensureDevice: never('the owned-device path'),
      ensureDeviceBooted: never('the emulator boot'),
    });
    await h.run();
    const { phoneReverses, ...state } = readState() as Record<string, unknown>;
    expect(phoneReverses).toEqual({ android: { serial: 'RFCR7081Q9L', ports: [8082] } });
    expect(JSON.stringify(state)).not.toContain('RFCR7081Q9L');
    expect(loadConfig()?.projects?.[root]?.platforms?.android).toBeUndefined();
    const records = parseNdjsonText(readFileSync(join(workspaceLogsDir(root), 'build-android.ndjson'), 'utf8'));
    expect(records.find((record) => record.event === 'launch_attempt')).toMatchObject({
      physical: true,
      deviceId: 'RFCR7081Q9L',
    });
  });
});

test('a signature conflict on install names the conflict instead of blaming the cable', async () => {
  const h = harness({
    device: true,
    listDevices: async () => ({ emulators: [], physical: [{ serial: 'RFCR7081Q9L' }], unhealthy: [] }),
    deviceModel: async () => 'SM-G996W',
    isEmulatorDevice: async () => false,
    checkCapacity: never('the device-capacity check'),
    ensureDevice: never('the owned-device path'),
    ensureDeviceBooted: never('the emulator boot'),
    install: () => ({
      failed: true,
      code: 'STIM_INSTALL_FAILED',
      reason: 'adb install failed for app.apk: INSTALL_FAILED_UPDATE_INCOMPATIBLE',
    }),
  });
  const result = await h.run();
  expect(result.ok).toBe(false);
  expect(result.error?.remedy).toMatch(/signer|uninstall/i);
  expect(result.error?.remedy).not.toMatch(/still connected/);
});

test.each([
  ['adb: device still authorizing', /Unlock the device.*USB debugging.*adb -s RFCR7081Q9L get-state/],
  ['adb: device offline', /Reconnect the device.*adb reconnect.*adb -s RFCR7081Q9L get-state/],
])(
  'a transient %s failure on a physical device gives physical-device advice without mentioning an emulator',
  async (reason, expected) => {
    const h = harness({
      device: true,
      listDevices: async () => ({ emulators: [], physical: [{ serial: 'RFCR7081Q9L' }], unhealthy: [] }),
      deviceModel: async () => 'SM-G996W',
      isEmulatorDevice: async () => false,
      checkCapacity: never('the device-capacity check'),
      ensureDevice: never('the owned-device path'),
      ensureDeviceBooted: never('the emulator boot'),
      install: () => ({ failed: true, code: 'STIM_INSTALL_FAILED', reason: `adb install failed: ${reason}` }),
    });
    const result = await h.run();
    expect(result.ok).toBe(false);
    expect(result.error?.remedy).toMatch(expected);
    expect(result.error?.remedy).not.toMatch(/emulator|stim stop/i);
  },
);

test('the wired line reports the reverses that were actually registered', async () => {
  const h = harness({
    launch: (args: LaunchArgs = {}) => ({
      ok: true,
      mode: 'am-start',
      component: 'com.example.app/.MainActivity',
      devClientNote: null,
      reversed: ['tcp:8082->tcp:8082'],
      debugHttpHost: '10.0.2.2:8082',
      debugHttpHostNote: null,
      ...args,
    }),
  });
  await h.run();
  const wired = labelled(h.stderr, 'metro').join(' ');
  expect(wired).toContain('tcp:8082->tcp:8082');
  expect(wired).not.toContain('tcp:8081');
});

describe('an APK the device already holds', () => {
  test('the skip is named on the install line and carried in the facts', async () => {
    const h = harness({
      resolveCached: () => '/cache/app-debug.apk',
      build: never('the build'),
      install: (args: InstallArgs = {}) => ({ ok: true, apkPath: args.apkPath ?? '', skipped: true }),
    });
    const result = await h.run();

    expect(result.ok).toBe(true);
    expect(labelled(h.stderr, 'install')[0]).toMatch(/unchanged \(emulator-5584 already has this build\)/);
    assert(result.facts);
    expect(result.facts.installSkipped).toBe(true);
  });

  test('an install that really ran reports installSkipped false', async () => {
    const h = harness({ resolveCached: () => '/cache/app-debug.apk', build: never('the build') });
    const result = await h.run();

    assert(result.facts);
    expect(result.facts.installSkipped).toBe(false);
    expect(labelled(h.stderr, 'install')[0]).not.toMatch(/skipped/);
  });
});

describe('--device: the lease on the device', () => {
  const SERIAL = 'RFCR7081Q9L';
  const OTHER_ROOT = '/worktree/theirs';
  const CONNECTED = { emulators: [], physical: [{ serial: SERIAL }], unhealthy: [] };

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

  function leased(lease: RunLease, overrides: Record<string, unknown> = {}) {
    return harness({
      device: true,
      json: true,
      listDevices: async () => CONNECTED,
      deviceModel: async () => 'SM-G996W',
      isEmulatorDevice: async () => false,
      acquireLease: async () => ({ status: 'leased', kind: 'run', expiresAt: lease.expiresAt }),
      makeRunLease: () => lease,
      ...overrides,
    });
  }

  test('a successful device run reports the lease it held; an emulator run reports none', async () => {
    const { lease } = fakeLease();
    const h = leased(lease);
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(JSON.parse(h.stdout[0] as string).lease).toEqual({ kind: 'run', expiresAt: lease.expiresAt });

    const emulator = harness({ json: true });
    await emulator.run();
    expect(JSON.parse(emulator.stdout[0] as string)).not.toHaveProperty('lease');
  });

  test('every device step raises the lease: install, launch, the collector, the bundle deadline', async () => {
    const { lease, raises } = fakeLease();
    await leased(lease).run();
    expect(raises).toEqual([ADB_INSTALL_TIMEOUT_MS, 0, 0, DEBUG_VERIFY_STEP_MS]);
  });

  test('the lease is released on success and on failure', async () => {
    const ok = fakeLease();
    expect((await leased(ok.lease).run()).ok).toBe(true);
    expect(ok.released).toHaveLength(1);

    const failed = fakeLease();
    const result = await leased(failed.lease, {
      install: () => ({ failed: true, reason: 'adb said no' }),
    }).run();
    expect(result.ok).toBe(false);
    expect(failed.released).toHaveLength(1);
  });

  test('a lease lost before the install refuses with STIM_DEVICE_LOST and installs nothing', async () => {
    const { lease } = fakeLease({
      raise: () => ({ ok: false, holder: OTHER_ROOT, expiresAt: null }),
      facts: () => null,
    });
    const h = leased(lease);
    const result = await h.run();

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('STIM_DEVICE_LOST');
    expect(h.calls.install).toEqual([]);
    expect(JSON.parse(h.stdout[0] as string).lease).toBe(null);
  });

  test('a device another workspace leases refuses with the holder in the JSON', async () => {
    const taken = takeLease({
      root: OTHER_ROOT,
      platform: 'android',
      id: SERIAL,
      deviceName: 'Test Device',
      kind: 'declared',
    });
    assert(taken.status === 'taken');
    const h = harness({
      device: true,
      json: true,
      wait: '0',
      listDevices: async () => CONNECTED,
      deviceModel: async () => 'SM-G996W',
      isEmulatorDevice: async () => false,
    });
    const result = await h.run();

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('STIM_DEVICE_BUSY');
    expect(h.calls.install).toEqual([]);
    expect(JSON.parse(h.stdout[0] as string).lease).toEqual({
      platform: 'android',
      id: SERIAL,
      deviceName: 'Test Device',
      holder: OTHER_ROOT,
      expiresAt: taken.lease.expiresAt,
    });
  });

  test('--no-wait installs on a leased device without taking one', async () => {
    takeLease({ root: OTHER_ROOT, platform: 'android', id: SERIAL, deviceName: 'Test Device', kind: 'declared' });
    const h = harness({
      device: true,
      json: true,
      wait: false,
      listDevices: async () => CONNECTED,
      deviceModel: async () => 'SM-G996W',
      isEmulatorDevice: async () => false,
    });
    const result = await h.run();

    expect(result.ok).toBe(true);
    expect(h.calls.install[0]?.serial).toBe(SERIAL);
    expect(h.stderr.join('\n')).toMatch(/--no-wait: \/worktree\/theirs holds Test Device/);
    expect(JSON.parse(h.stdout[0] as string).lease).toBe(null);
    expect(listLeaseFiles()).toHaveLength(1);
  });

  test('a free device is leased by the run and released at the end', async () => {
    const h = harness({
      device: true,
      listDevices: async () => CONNECTED,
      deviceModel: async () => 'SM-G996W',
      isEmulatorDevice: async () => false,
    });
    expect((await h.run()).ok).toBe(true);
    expect(h.stderr.join('\n')).toMatch(new RegExp(`run lease on ${SERIAL} until`));
    expect(listLeaseFiles()).toEqual([]);
  });

  test('an unusable wait value and both flags at once are STIM_BAD_ARG', async () => {
    const bad = await harness({
      device: true,
      wait: 'soon',
      listDevices: async () => CONNECTED,
      isEmulatorDevice: async () => false,
    }).run();
    expect(bad.error?.message).toMatch(/Invalid --wait value/);

    const both = await harness({
      device: true,
      wait: false,
      waitConflict: true,
      listDevices: async () => CONNECTED,
      isEmulatorDevice: async () => false,
    }).run();
    expect(both.error?.message).toMatch(/--wait and --no-wait ask for opposite things/);
  });
});

describe('--device with no serial: the pool', () => {
  const FIRST = 'RFCR7081Q9L';
  const SECOND = 'ZY224T8XYZ';

  function pool(serials: string[], overrides: Record<string, unknown> = {}) {
    return harness({
      device: true,
      json: true,
      listDevices: async () => ({ emulators: [], physical: serials.map((serial) => ({ serial })), unhealthy: [] }),
      deviceModel: (serial: string) => `model-${serial}`,
      isEmulatorDevice: async () => false,
      checkCapacity: never('the device-capacity check'),
      ensureDevice: never('the owned-device path'),
      ...overrides,
    });
  }

  test('the first free serial in case-folded id order is taken', async () => {
    const h = pool([SECOND, FIRST]);
    expect((await h.run()).ok).toBe(true);
    expect(h.calls.install[0]?.serial).toBe(FIRST);
    expect(JSON.parse(h.stdout[0] as string).serial).toBe(FIRST);
    expect(JSON.parse(h.stdout[0] as string).deviceName).toBe(`model-${FIRST}`);
  });

  test('a serial another workspace leases is skipped for the free one', async () => {
    takeLease({ root: '/worktree/theirs', platform: 'android', id: FIRST, kind: 'declared' });
    const h = pool([FIRST, SECOND]);
    expect((await h.run()).ok).toBe(true);
    expect(h.calls.install[0]?.serial).toBe(SECOND);
  });

  test('a TCP serial is a candidate like any other', async () => {
    const h = pool(['192.168.1.5:5555']);
    expect((await h.run()).ok).toBe(true);
    expect(h.calls.install[0]?.serial).toBe('192.168.1.5:5555');
    expect(listLeaseFiles().map((entry) => entry.id)).toEqual([]);
  });

  test('an emulator serial is never a candidate', async () => {
    const h = pool([FIRST], { isEmulatorDevice: (serial: string) => serial === FIRST });
    const result = await h.run();
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe(NO_DEVICE);
  });

  test('two emulator-only serials refuse with each one own reason, not the count message', async () => {
    const h = pool([FIRST, SECOND], { isEmulatorDevice: () => true });
    const result = await h.run();
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe(NO_DEVICE);
    expect(result.error?.message).toMatch(new RegExp(`${FIRST} is an emulator, not a physical device`));
    expect(result.error?.message).toMatch(new RegExp(`${SECOND} is an emulator, not a physical device`));
    expect(result.error?.message).not.toMatch(/Several physical devices are connected/);
    expect(result.error?.remedy).toMatch(/without --device/);
  });

  test('a leased device that is not connected refuses, naming it and the way out', async () => {
    takeLease({ root, platform: 'android', id: 'GONE-SERIAL', kind: 'declared' });
    const h = pool([FIRST]);
    const result = await h.run();
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe(NO_DEVICE);
    expect(result.error?.message).toMatch(/This workspace leases GONE-SERIAL, and it is not connected/);
    expect(result.error?.remedy).toMatch(/stim device unlock/);
    expect(h.calls.install).toEqual([]);
  });

  test('every connected device leased elsewhere refuses with all of them named', async () => {
    takeLease({ root: '/worktree/one', platform: 'android', id: FIRST, kind: 'declared' });
    takeLease({ root: '/worktree/two', platform: 'android', id: SECOND, kind: 'declared' });
    const h = pool([FIRST, SECOND], { wait: '0' });
    const result = await h.run();
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('STIM_DEVICE_BUSY');
    expect(result.error?.message).toMatch(/\/worktree\/one/);
    expect(result.error?.message).toMatch(/\/worktree\/two/);
    expect(JSON.parse(h.stdout[0] as string).lease).toMatchObject({ platform: 'android', id: FIRST });
  });

  test('a named serial still goes through the resolver, not the pool', async () => {
    const h = pool([FIRST], { device: SECOND });
    const result = await h.run();
    expect(result.ok).toBe(false);
    expect(result.error?.message).toMatch(/is not connected\. adb reports these physical devices/);
  });
});

describe('the emulator device-profile flag', () => {
  test('the flag overrides the setting at the engine, and the payload reports the profile the AVD has', async () => {
    const settings = { android: { deviceProfile: 'pixel_6' } };
    const h = harness({
      json: true,
      resolveSettingsFor: () => settings,
      deviceProfile: 'pixel_tablet',
      listDeviceProfiles: () => ['pixel_6', 'pixel_fold', 'pixel_tablet'],
      ensureDevice: async (args: unknown) => {
        h.calls.ensureDevice.push(args);
        return { avdName: 'stim-app-412', consolePort: 5584, owned: true, deviceProfile: 'pixel_tablet' };
      },
    });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(h.calls.ensureDevice[0]).toMatchObject({ flags: { deviceProfile: 'pixel_tablet' } });
    expect(JSON.parse(h.stdout[0] ?? '{}').deviceProfile).toBe('pixel_tablet');
  });

  test('a plain run with neither flag nor setting never runs avdmanager to list profiles', async () => {
    const h = harness({ listDeviceProfiles: never('the avdmanager profile listing') });
    expect((await h.run()).ok).toBe(true);
    expect(h.calls.ensureDevice[0]).toMatchObject({ flags: { deviceProfile: null } });
  });
});

describe('the emulator system-image flag', () => {
  test('resolveSystemImage puts the flag over the setting', () => {
    const settings = { android: { systemImage: 'system-images;android-36;google_apis;arm64-v8a' } };
    expect(resolveSystemImage('system-images;android-35;google_apis;arm64-v8a', settings)).toBe(
      'system-images;android-35;google_apis;arm64-v8a',
    );
    expect(resolveSystemImage(null, settings)).toBe('system-images;android-36;google_apis;arm64-v8a');
    expect(resolveSystemImage('  ', settings)).toBe('system-images;android-36;google_apis;arm64-v8a');
    expect(resolveSystemImage(null, {})).toBe(null);
    expect(resolveSystemImage(null, null)).toBe(null);
  });

  test('androidSystemImageSetting reads android.systemImage and nothing shaped differently', () => {
    expect(androidSystemImageSetting({ android: { systemImage: 'system-images;android-36;google_apis;x86_64' } })).toBe(
      'system-images;android-36;google_apis;x86_64',
    );
    expect(androidSystemImageSetting({ android: { systemImage: '  ' } })).toBe(null);
    expect(androidSystemImageSetting({ android: { systemImage: 7 } })).toBe(null);
    expect(androidSystemImageSetting({ android: [] })).toBe(null);
    expect(androidSystemImageSetting(null)).toBe(null);
  });

  test('the flag reaches the engine and overrides the setting for that invocation', async () => {
    const settings = { android: { systemImage: 'system-images;android-36;google_apis;arm64-v8a' } };
    const fromSetting = harness({ resolveSettingsFor: () => settings });
    await fromSetting.run();
    expect(fromSetting.calls.ensureDevice[0]).toMatchObject({
      flags: { systemImage: 'system-images;android-36;google_apis;arm64-v8a' },
    });

    const fromFlag = harness({
      resolveSettingsFor: () => settings,
      systemImage: 'system-images;android-35;google_apis;arm64-v8a',
    });
    await fromFlag.run();
    expect(fromFlag.calls.ensureDevice[0]).toMatchObject({
      flags: { systemImage: 'system-images;android-35;google_apis;arm64-v8a' },
    });

    const neither = harness();
    await neither.run();
    expect(neither.calls.ensureDevice[0]).toMatchObject({ flags: { systemImage: null } });
  });

  test('with android.installImages never, an unknown system image refuses with STIM_BAD_ARG naming the installed ids, before anything is created', async () => {
    const h = harness({
      json: true,
      systemImage: `system-images;android-99;google_apis;${hostSystemImageArch()}`,
      resolveSettingsFor: () => ({ android: { installImages: 'never' } }),
    });
    const result = await h.run();
    expect(result.ok).toBe(false);
    const stdout0 = h.stdout[0];
    assert(stdout0);
    const payload = JSON.parse(stdout0);
    expect(payload.code).toBe('STIM_BAD_ARG');
    expect(payload.message).toMatch(/No installed Android system image is named "system-images;android-99/);
    expect(payload.message).toMatch(
      /system-images;android-36;google_apis;arm64-v8a, system-images;android-35;google_apis;arm64-v8a/,
    );
    expect(payload.remedy).toMatch(/--system-image/);
    expect(payload.remedy).toMatch(/--install "system-images;android-99/);
    expect(h.calls.ensureDevice.length).toBe(0);
  });

  test('with android.installImages auto, an uninstalled image for this host goes to the installer before the device', async () => {
    const wanted = `system-images;android-99;google_apis;${hostSystemImageArch()}`;
    const asked: unknown[] = [];
    const h = harness({
      systemImage: wanted,
      ensureImage: async (args: { requested: string | null; policy: string }) => {
        asked.push([args.requested, args.policy, h.calls.ensureDevice.length]);
        return { ok: true as const, installed: true };
      },
    });
    expect((await h.run()).ok).toBe(true);
    expect(asked).toEqual([[wanted, 'auto', 0]]);
    expect(h.calls.ensureDevice[0]).toMatchObject({ flags: { systemImage: wanted } });
  });

  test('a foldable profile is checked again against the image the run just installed', async () => {
    const wanted = `system-images;android-99;google_apis;${hostSystemImageArch()}`;
    const images = [...IMAGES];
    const h = harness({
      json: true,
      systemImage: wanted,
      deviceProfile: 'pixel_fold',
      listDeviceProfiles: () => ['pixel_6', 'pixel_fold'],
      listSystemImages: () => images,
      ensureImage: async () => {
        images.push({ api: 99, tag: 'google_apis', arch: hostSystemImageArch(), pkg: wanted });
        return { ok: true as const, installed: true };
      },
    });
    expect((await h.run()).ok).toBe(false);
    expect(JSON.parse(h.stdout[0] ?? '{}')).toMatchObject({
      code: 'STIM_BAD_ARG',
      message: expect.stringContaining('foldable support'),
    });
    expect(h.calls.ensureDevice.length).toBe(0);
  });

  test.each([
    { bootPending: false, avdOnDisk: true, installs: false },
    { bootPending: true, avdOnDisk: true, installs: true },
    { bootPending: false, avdOnDisk: false, installs: true },
  ])(
    'an owned emulator that finished a boot and still exists skips the image install (%j)',
    async ({ bootPending, avdOnDisk, installs }) => {
      const avds = join(root, 'avds');
      const previous = process.env.ANDROID_AVD_HOME;
      process.env.ANDROID_AVD_HOME = avds;
      try {
        if (avdOnDisk) {
          mkdirSync(join(avds, 'stim-kept.avd'), { recursive: true });
          writeFileSync(join(avds, 'stim-kept.ini'), `path=${join(avds, 'stim-kept.avd')}\n`);
        }
        upsertProject(root, { platforms: { android: { avdName: 'stim-kept', owned: true, bootPending } } });
        let asked = 0;
        const h = harness({
          systemImage: `system-images;android-99;google_apis;${hostSystemImageArch()}`,
          ensureImage: async () => {
            asked += 1;
            return { ok: true as const, installed: false };
          },
        });
        await h.run();
        expect(asked).toBe(installs ? 1 : 0);
      } finally {
        if (previous === undefined) delete process.env.ANDROID_AVD_HOME;
        else process.env.ANDROID_AVD_HOME = previous;
      }
    },
  );

  test('a run cancelled during the image install prints one cancellation payload', async () => {
    const controller = new AbortController();
    const h = harness({
      json: true,
      context: testContext({ signal: controller.signal }),
      ensureImage: async () => {
        controller.abort();
        throw new Error('cancelled');
      },
    });
    expect((await h.run()).ok).toBe(false);
    expect(h.stdout.map((line) => JSON.parse(line).code)).toEqual(['STIM_CANCELLED']);
    expect(h.calls.ensureDevice.length).toBe(0);
  });

  test('a failed image install refuses before any device is created', async () => {
    const h = harness({
      json: true,
      ensureImage: async () => ({
        ok: false as const,
        code: NO_DEVICE,
        message: 'licenses',
        remedy: 'sdkmanager --licenses',
      }),
    });
    expect((await h.run()).ok).toBe(false);
    expect(JSON.parse(h.stdout[0] ?? '{}')).toMatchObject({ code: NO_DEVICE, remedy: 'sdkmanager --licenses' });
    expect(h.calls.ensureDevice.length).toBe(0);
  });

  test('an unknown system image set at the machine layer names that layer in the refusal', async () => {
    saveConfig({
      version: 2,
      projects: {},
      repos: {},
      android: { systemImage: 'system-images;android-99;google_apis;arm64-v8a', installImages: 'never' },
    });
    const h = harness({ json: true });
    const result = await h.run();
    expect(result.ok).toBe(false);
    const stdout0 = h.stdout[0];
    assert(stdout0);
    const payload = JSON.parse(stdout0);
    expect(payload.code).toBe('STIM_BAD_ARG');
    expect(payload.message).toMatch(/android\.systemImage is set at the machine layer\./);
    expect(payload.remedy).toMatch(/stim settings set android\.systemImage <value> --scope machine/);
    expect(payload.remedy).toMatch(/stim settings unset android\.systemImage --scope machine/);
    expect(h.calls.ensureDevice.length).toBe(0);
  });

  test('a plain run with neither flag nor setting never reads the system-image listing', async () => {
    let listed = 0;
    const h = harness({
      listSystemImages: () => {
        listed += 1;
        return IMAGES;
      },
    });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(listed).toBe(0);
  });

  test('an unreadable SDK is a structured refusal, not a stack trace', async () => {
    const h = harness({
      json: true,
      systemImage: 'system-images;android-36;google_apis;arm64-v8a',
      listSystemImages: () => {
        throw new Error('EACCES: permission denied');
      },
    });
    const result = await h.run();
    expect(result.ok).toBe(false);
    const stdout0 = h.stdout[0];
    assert(stdout0);
    const payload = JSON.parse(stdout0);
    expect(payload.code).toBe(NO_DEVICE);
    expect(payload.message).toMatch(/Could not read the installed Android system images: EACCES/);
    expect(h.calls.ensureDevice.length).toBe(0);
  });

  test('a blank value is STIM_BAD_ARG on its own', async () => {
    const h = harness({ json: true, systemImage: '   ' });
    const result = await h.run();
    expect(result.ok).toBe(false);
    const stdout0 = h.stdout[0];
    assert(stdout0);
    expect(JSON.parse(stdout0).code).toBe('STIM_BAD_ARG');
    expect(JSON.parse(stdout0).message).toMatch(/--system-image was given an empty id/);
    expect(h.calls.ensureDevice.length).toBe(0);
  });

  test('the --json payload reports the system image the owned AVD actually has', async () => {
    const h = harness({
      json: true,
      ensureDevice: async () => ({
        avdName: 'stim-app-412',
        consolePort: 5584,
        owned: true,
        systemImage: 'system-images;android-36;google_apis;arm64-v8a',
      }),
    });
    await h.run();
    const stdout0 = h.stdout[0];
    assert(stdout0);
    expect(JSON.parse(stdout0).systemImage).toBe('system-images;android-36;google_apis;arm64-v8a');
  });
});

describe('run statistics', () => {
  beforeEach(() =>
    setExecutor(
      makeExecutor({
        runFile: (file) => {
          if (file === 'git') throw new Error('not a git checkout');
          return '';
        },
      }),
    ),
  );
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
    const { runs, recordStats } = recorder();
    let clock = 1_700_000_000_000;
    const h = harness({ recordStats, now: () => (clock += 1000) });

    expect((await h.run()).ok).toBe(true);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.run).toEqual({
      platform: 'android',
      projectKey: realpathSync.native(root),
      failed: false,
      cacheHit: false,
      waitedForBuild: false,
      durationMs: expect.any(Number),
      coldBuildMs: 161000,
      placement: { decision: 'here', reason: 'no remote machine is paired', slotWaitMs: 0 },
    });
    expect((runs[0]?.run.durationMs as number) > 0).toBe(true);
    expect(runs[0]?.now).toBe(clock);
  });

  test('a compiling run without remote machines records its local placement and slot wait', async () => {
    const { runs, recordStats } = recorder();
    const result = await harness({
      recordStats,
      getLimits: () => ({ maxBuilds: 1, maxDevices: 0 }),
      acquireSlot: async () => ({ acquired: true, unlimited: true, slotWaitMs: 5000 }),
    }).run();

    expect(result.ok).toBe(true);
    expect(runs[0]?.run.placement).toEqual({
      decision: 'here',
      reason: 'no remote machine is paired',
      slotWaitMs: 5000,
    });
  });

  function pairMini() {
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
  }

  async function runWithBuild(selected: string, overrides: Parameters<typeof harness>[0]) {
    process.env.STIM_REMOTE_BUILD = selected;
    try {
      return await harness(overrides).run();
    } finally {
      delete process.env.STIM_REMOTE_BUILD;
    }
  }

  test('a compiling run with a paired remote machine records where it built and why', async () => {
    pairMini();
    const { runs, recordStats } = recorder();

    expect((await runWithBuild('local', { recordStats })).ok).toBe(true);
    expect(runs[0]?.run.placement).toEqual({ decision: 'here', reason: '--remote-build local', slotWaitMs: 0 });
  });

  test('a fallback that no machine caused counts against none', async () => {
    pairMini();
    const { runs, recordStats } = recorder();

    expect((await runWithBuild('remote', { recordStats })).ok).toBe(true);
    expect(runs[0]?.run.placement).toEqual({
      decision: 'fell-back',
      reason: expect.stringMatching(/^this app is not in a git checkout/),
      slotWaitMs: 0,
    });
  });

  test('a cache hit with a paired remote machine compiles nothing and records no placement', async () => {
    pairMini();
    const { runs, recordStats } = recorder();

    await runWithBuild('remote', { recordStats, resolveCached: () => fakeApk(), build: never('the build') });
    expect(runs[0]?.run).not.toHaveProperty('placement');
  });

  test('the run enters each phase at its real step, and a cache hit skips compile', async () => {
    const steps: string[] = [];
    const outcomes: string[] = [];
    const progress = {
      step: (phase: string) => steps.push(phase),
      miss: () => outcomes.push(`${steps.at(-1)}:miss`),
      hit: () => outcomes.push(`${steps.at(-1)}:hit`),
      output: () => {},
      deviceSetup: () => {},
      deviceSetupKnown: () => undefined,
      cacheEntry: () => {},
      activity: () => {},
      waitingOn: () => {},
      estimate: () => {},
      durations: () => ({}),
      clear: () => {},
    };
    expect((await harness({ progress }).run()).ok).toBe(true);
    expect(steps).toEqual(['cache-lookup', 'compile', 'device', 'install', 'launch']);
    expect(outcomes[0]).toBe('cache-lookup:miss');

    steps.length = 0;
    outcomes.length = 0;
    expect((await harness({ progress, resolveCached: () => fakeApk(), build: never('the build') }).run()).ok).toBe(
      true,
    );
    expect(steps).toEqual(['cache-lookup', 'device', 'install', 'launch']);
    expect(outcomes).toEqual(['cache-lookup:hit']);
  });

  test('the run tells its progress whether it set up its device or found it running', async () => {
    const seen: unknown[] = [];
    const progress = {
      step: () => {},
      miss: () => {},
      hit: () => {},
      output: () => {},
      deviceSetup: (setup: unknown) => seen.push(setup),
      deviceSetupKnown: () => undefined,
      cacheEntry: () => {},
      activity: () => {},
      waitingOn: () => {},
      estimate: () => {},
      durations: () => ({}),
      clear: () => {},
    };
    const ensureDevice = (setup: boolean) => async () => ({
      avdName: 'stim-app-412',
      consolePort: 5584,
      owned: true,
      ...(setup ? { setup: true } : {}),
    });
    expect((await harness({ progress, ensureDevice: ensureDevice(true) }).run()).ok).toBe(true);
    expect((await harness({ progress, ensureDevice: ensureDevice(false) }).run()).ok).toBe(true);
    expect(seen).toEqual([true, false]);
  });

  test('a cache hit compiles nothing, so it carries no build duration', async () => {
    const { runs, recordStats } = recorder();
    const h = harness({ recordStats, resolveCached: () => fakeApk(), build: never('the build') });

    expect((await h.run()).ok).toBe(true);
    expect(runs[0]?.run).not.toHaveProperty('coldBuildMs');
    expect(runs[0]?.run).not.toHaveProperty('podsMs');
    expect(readBuildLedger().at(-1)).not.toHaveProperty('compilerCache');
  });

  test("the heartbeat is sized by this project's last cold build", async () => {
    const seen: unknown[] = [];
    const h = harness({
      readEstimates: () => ({ coldBuildMs: 190_000, podsMs: null }),
      build: async (_args: BuildArgs = {}, options: { estimateMs?: number | null } = {}) => {
        seen.push(options.estimateMs);
        return makeAndroidBuildSuccess({ apkPath: fakeApk(), durationMs: 161000, lastLines: [] });
      },
    });

    expect((await h.run()).ok).toBe(true);
    expect(seen).toEqual([190_000]);
  });

  test('a stats file this Stim cannot read costs the run nothing: it builds with no estimate', async () => {
    writeFileSync(join(home, 'stats.json'), 'not json at all');
    const { recordStats } = recorder();
    const seen: unknown[] = [];
    const h = harness({
      recordStats,
      build: async (_args: BuildArgs = {}, options: { estimateMs?: number | null } = {}) => {
        seen.push(options.estimateMs);
        return makeAndroidBuildSuccess({ apkPath: fakeApk(), durationMs: 161000, lastLines: [] });
      },
    });

    expect((await h.run()).ok).toBe(true);
    expect(seen).toEqual([null]);
    expect(h.stderr.some((line) => /stats/i.test(line))).toBe(false);
    expect(readFileSync(join(home, 'stats.json'), 'utf-8')).toBe('not json at all');
  });

  test('a cache hit is recorded as a hit', async () => {
    const { runs, recordStats } = recorder();
    const h = harness({ recordStats, resolveCached: () => fakeApk(), build: never('the build') });

    expect((await h.run()).ok).toBe(true);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.run.cacheHit).toBe('local');
  });

  test('a run that ends through fail() is recorded once as failed', async () => {
    const { runs, recordStats } = recorder();
    const h = harness({
      recordStats,
      build: async () =>
        makeAndroidBuildFailure({ code: BUILD_ERROR, reason: 'Gradle failed.', durationMs: 1, lastLines: [] }),
    });

    expect((await h.run()).ok).toBe(false);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.run.failed).toBe(true);
  });

  test('an uncached build with an uncertain fingerprint has no keyed run statistic', async () => {
    const { runs, recordStats } = recorder();
    const h = harness({ recordStats, fingerprint: async () => ({ uncertain: 'fixture' }) });

    expect((await h.run()).ok).toBe(true);
    expect(runs).toEqual([]);
  });

  test('an uncaught exception after the cache key is recorded as failed, once', async () => {
    const { runs, recordStats } = recorder();
    const h = harness({
      recordStats,
      build: async () => {
        throw new Error('gradle exploded');
      },
    });

    await expect(h.run()).rejects.toThrow(/gradle exploded/);
    expect(runs).toHaveLength(1);
    expect(runs[0]?.run.failed).toBe(true);
  });
});

describe('optimization configuration', () => {
  test('disabling artifact caching skips both reads and writes in both provider tiers', async () => {
    const h = harness({
      resolveSettingsFor: () => ({ optimizations: { buildCache: false } }),
      resolveCached: never('local lookup'),
      storeCached: never('local store'),
      loadProvider: never('legacy provider'),
      loadCacheProviderModule: never('cache provider'),
      resolveCacheProvider: () => ({ provider: 'fixture', options: {} }),
    });
    expect((await h.run()).ok).toBe(true);
    expect(h.calls.build).toHaveLength(1);
    expect(h.calls.uploadRemoteBuild).toHaveLength(0);
  });

  test('disabling remote caching keeps local artifact reuse', async () => {
    const h = harness({
      resolveSettingsFor: () => ({ optimizations: { remoteBuildCache: false } }),
      resolveCached: () => '/cache/app.apk',
      build: never('build'),
      loadProvider: never('legacy provider'),
      loadCacheProviderModule: never('cache provider'),
      resolveCacheProvider: () => ({ provider: 'fixture', options: {} }),
    });
    expect((await h.run()).facts?.cacheHit).toBe('local');
  });

  test('disabling release bundle swaps compiles current JS even with an existing artifact', async () => {
    const h = harness({
      variant: 'release',
      resolveSettingsFor: () => ({ optimizations: { releaseBundleSwap: false } }),
      resolveCached: never('release artifact lookup'),
      swapApk: never('bundle swap'),
    });
    expect((await h.run()).ok).toBe(true);
    expect(h.calls.build).toHaveLength(1);
    expect(h.calls.storeCached).toHaveLength(1);
  });

  test('native switches disable injected ccache and ABI narrowing and reach the Gradle engine', async () => {
    const engine: unknown[] = [];
    const h = harness({
      deviceAbi: async () => 'arm64-v8a',
      ccacheFor: never('ccache setup'),
      resolveSettingsFor: () => ({
        optimizations: { android: { compilerCache: 'none', pch: 'on', gradleBuildCache: false, targetAbiOnly: false } },
      }),
      build: async (args: unknown, opts: unknown) => {
        engine.push(args, opts);
        return makeAndroidBuildSuccess({ apkPath: fakeApk(), durationMs: 1 });
      },
    });
    expect((await h.run()).ok).toBe(true);
    expect(engine[0]).toMatchObject({ abi: null });
    expect(engine[1]).toMatchObject({
      ccache: null,
      cas: null,
      compilerCacheDisabled: true,
      pch: 'on',
      buildCache: false,
    });
    expect(h.calls.storeCached[0]?.[1]).toMatch(/opt-/);
  });
});

test('CAS Release builds skip the legacy Expo provider that cannot key compiler identity', async () => {
  const { manifest } = writeCasToolchain(home);
  const h = harness({
    variant: 'release',
    resolveSettingsFor: () => ({ optimizations: { android: { compilerCache: 'cas', casToolchain: manifest } } }),
    loadProvider: never('legacy Expo provider'),
    resolveRemoteBuild: never('legacy lookup'),
    uploadRemoteBuild: never('legacy upload'),
  });
  expect((await h.run()).ok).toBe(true);
  expect(h.calls.storeCached[0]?.[1]).toMatch(/apple-cas-/);
});

function writeMachineOptimizations(optimizations: Record<string, unknown>): string {
  const file = join(home, 'config.json');
  const current = existsSync(file) ? JSON.parse(readFileSync(file, 'utf-8')) : { version: 2, projects: {}, repos: {} };
  writeFileSync(file, JSON.stringify({ ...current, optimizations }));
  return file;
}

const CCACHE_SETUP = {
  dir: '/ccache',
  statsLog: '/ccache/stats.log',
  env: { CMAKE_CXX_COMPILER_LAUNCHER: '/opt/homebrew/bin/ccache' },
};

test('a CAS toolchain that is gone builds with ccache and says so once', async () => {
  const missing = join(home, 'missing-toolchain.json');
  const file = writeMachineOptimizations({ android: { compilerCache: 'cas', casToolchain: missing } });
  const options: Record<string, unknown>[] = [];
  const h = harness({
    ccacheFor: () => CCACHE_SETUP,
    build: async (_args: BuildArgs = {}, opts: Record<string, unknown> = {}) => {
      options.push(opts);
      return makeAndroidBuildSuccess({ apkPath: fakeApk(), durationMs: 1 });
    },
  });
  expect((await h.run()).ok).toBe(true);
  expect(options[0]).toMatchObject({ cas: null, ccache: CCACHE_SETUP, compilerCacheDisabled: false });
  const warnings = h.stderr.filter((line) => line.includes('optimizations.android.casToolchain'));
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toBe(
    `  cache       Warning: optimizations.android.casToolchain in ${file} could not be used: ` +
      `ENOENT: no such file or directory, open '${missing}'. Android builds fall back to ccache when it is available.`,
  );
  expect(h.calls.storeCached[0]?.[1]).not.toMatch(/apple-cas-/);
});

test('a CAS selection with no toolchain at all falls back instead of refusing', async () => {
  const file = writeMachineOptimizations({ android: { compilerCache: 'cas' } });
  const options: Record<string, unknown>[] = [];
  const h = harness({
    ccacheFor: () => CCACHE_SETUP,
    build: async (_args: BuildArgs = {}, opts: Record<string, unknown> = {}) => {
      options.push(opts);
      return makeAndroidBuildSuccess({ apkPath: fakeApk(), durationMs: 1 });
    },
  });
  expect((await h.run()).ok).toBe(true);
  expect(options[0]).toMatchObject({ cas: null, ccache: CCACHE_SETUP });
  expect(h.stderr.filter((line) => line.includes('Warning: optimizations.android.compilerCache'))).toEqual([
    `  cache       Warning: optimizations.android.compilerCache in ${file} is "cas", but no ` +
      'optimizations.android.casToolchain or STIM_ANDROID_CAS_TOOLCHAIN names the toolchain manifest. ' +
      'Android builds fall back to ccache when it is available.',
  ]);
});

test('a disabled compiler cache keeps a dead toolchain key inert and never claims ccache', async () => {
  writeMachineOptimizations({ android: { compilerCache: 'none', casToolchain: join(home, 'gone.json') } });
  const options: Record<string, unknown>[] = [];
  const h = harness({
    ccacheFor: never('ccache setup'),
    build: async (_args: BuildArgs = {}, opts: Record<string, unknown> = {}) => {
      options.push(opts);
      return makeAndroidBuildSuccess({ apkPath: fakeApk(), durationMs: 1 });
    },
  });
  expect((await h.run()).ok).toBe(true);
  expect(options[0]).toMatchObject({ cas: null, ccache: null, compilerCacheDisabled: true });
  expect(h.stderr.filter((line) => line.includes('ccache'))).toEqual([
    '  cache       compilation cache unavailable; no C++ compile went through ccache',
  ]);
});

test('a toolchain path that is not absolute reports the backend the build actually uses', async () => {
  const file = writeMachineOptimizations({ android: { compilerCache: 'none', casToolchain: 'relative.json' } });
  const h = harness({ ccacheFor: never('ccache setup') });
  expect((await h.run()).ok).toBe(true);
  expect(h.stderr.filter((line) => line.includes('Warning: optimizations.android.casToolchain'))).toEqual([
    `  cache       Warning: optimizations.android.casToolchain in ${file} is "relative.json", which is not an ` +
      'absolute path to a toolchain JSON manifest. Android builds use no compiler cache, because ' +
      'optimizations.android.compilerCache is "none".',
  ]);
});

test('an unusable CAS manifest in the environment falls back without naming a config file', async () => {
  const previous = process.env.STIM_ANDROID_CAS_TOOLCHAIN;
  const missing = join(home, 'missing-toolchain.json');
  process.env.STIM_ANDROID_CAS_TOOLCHAIN = missing;
  try {
    const h = harness({ ccacheFor: () => CCACHE_SETUP });
    expect((await h.run()).ok).toBe(true);
    expect(h.stderr.filter((line) => line.includes('STIM_ANDROID_CAS_TOOLCHAIN'))).toEqual([
      '  cache       Warning: STIM_ANDROID_CAS_TOOLCHAIN in the environment could not be used: ' +
        `ENOENT: no such file or directory, open '${missing}'. Android builds fall back to ccache when it is ` +
        'available.',
    ]);
  } finally {
    if (previous === undefined) delete process.env.STIM_ANDROID_CAS_TOOLCHAIN;
    else process.env.STIM_ANDROID_CAS_TOOLCHAIN = previous;
  }
});

test.each(['auto', 'ccache', 'cas', 'none'] as const)(
  'a casToolchain that is not a string builds with compilerCache %s instead of refusing',
  async (compilerCache) => {
    const file = writeMachineOptimizations({ android: { compilerCache, casToolchain: null } });
    const options: Record<string, unknown>[] = [];
    const h = harness({
      ccacheFor: () => CCACHE_SETUP,
      build: async (_args: BuildArgs = {}, opts: Record<string, unknown> = {}) => {
        options.push(opts);
        return makeAndroidBuildSuccess({ apkPath: fakeApk(), durationMs: 1 });
      },
    });
    expect((await h.run()).ok).toBe(true);
    expect(options[0]).toMatchObject({
      cas: null,
      ccache: compilerCache === 'none' ? null : CCACHE_SETUP,
      compilerCacheDisabled: compilerCache === 'none',
    });
    expect(h.stderr.filter((line) => line.includes('Warning: optimizations.android.casToolchain'))).toEqual([
      `  cache       Warning: optimizations.android.casToolchain in ${file} is null, which is not an absolute ` +
        'path to a toolchain JSON manifest. ' +
        (compilerCache === 'none'
          ? 'Android builds use no compiler cache, because optimizations.android.compilerCache is "none".'
          : 'Android builds fall back to ccache when it is available.'),
    ]);
  },
);

test('the fallback warning does not promise ccache when ccache is not installed', async () => {
  writeMachineOptimizations({ android: { compilerCache: 'cas', casToolchain: join(home, 'gone.json') } });
  const options: Record<string, unknown>[] = [];
  const h = harness({
    ccacheFor: () => null,
    build: async (_args: BuildArgs = {}, opts: Record<string, unknown> = {}) => {
      options.push(opts);
      return makeAndroidBuildSuccess({ apkPath: fakeApk(), durationMs: 1 });
    },
  });
  expect((await h.run()).ok).toBe(true);
  expect(options[0]).toMatchObject({ cas: null, ccache: null });
  const warnings = h.stderr.filter((line) => line.includes('Warning: optimizations.android.casToolchain'));
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).toContain('Android builds fall back to ccache when it is available.');
});

test('a CAS manifest that parses but names no compiler falls back with the field it lacks', async () => {
  const manifest = join(home, 'partial-toolchain.json');
  writeFileSync(manifest, JSON.stringify({ ndk: join(home, 'ndk') }));
  const file = writeMachineOptimizations({ android: { compilerCache: 'cas', casToolchain: manifest } });
  const h = harness({ ccacheFor: () => CCACHE_SETUP });
  expect((await h.run()).ok).toBe(true);
  expect(h.stderr.filter((line) => line.includes('Warning: optimizations.android.casToolchain'))).toEqual([
    `  cache       Warning: optimizations.android.casToolchain in ${file} could not be used: ${manifest} declares ` +
      'no clang, clangxx, lld, ar, ranlib, resourceDir. Android builds fall back to ccache when it is available.',
  ]);
});

test('a CAS manifest with no resourceDir builds with ccache instead of failing the compile', async () => {
  const { manifest } = writeCasToolchain(home, { resourceDir: undefined });
  const file = writeMachineOptimizations({ android: { compilerCache: 'cas', casToolchain: manifest } });
  const options: Record<string, unknown>[] = [];
  const h = harness({
    ccacheFor: () => CCACHE_SETUP,
    build: async (_args: BuildArgs = {}, opts: Record<string, unknown> = {}) => {
      options.push(opts);
      return makeAndroidBuildSuccess({ apkPath: fakeApk(), durationMs: 1 });
    },
  });
  expect((await h.run()).ok).toBe(true);
  expect(options[0]).toMatchObject({ cas: null, ccache: CCACHE_SETUP });
  expect(h.calls.storeCached[0]?.[1]).not.toMatch(/apple-cas-/);
  expect(h.stderr.filter((line) => line.includes('Warning: optimizations.android.casToolchain'))).toEqual([
    `  cache       Warning: optimizations.android.casToolchain in ${file} could not be used: ${manifest} declares ` +
      'no resourceDir. Android builds fall back to ccache when it is available.',
  ]);
});

test.skipIf(process.platform === 'win32')(
  'a CAS manifest whose compiler is not executable builds with ccache instead of spawning EACCES (POSIX executable bit; skipped on win32)',
  async () => {
    const { manifest, binary } = writeCasToolchain(home);
    chmodSync(binary, 0o644);
    const file = writeMachineOptimizations({ android: { compilerCache: 'cas', casToolchain: manifest } });
    const options: Record<string, unknown>[] = [];
    const h = harness({
      ccacheFor: () => CCACHE_SETUP,
      build: async (_args: BuildArgs = {}, opts: Record<string, unknown> = {}) => {
        options.push(opts);
        return makeAndroidBuildSuccess({ apkPath: fakeApk(), durationMs: 1 });
      },
    });
    expect((await h.run()).ok).toBe(true);
    expect(options[0]).toMatchObject({ cas: null, ccache: CCACHE_SETUP });
    expect(h.calls.storeCached[0]?.[1]).not.toMatch(/apple-cas-/);
    expect(h.stderr.filter((line) => line.includes('Warning: optimizations.android.casToolchain'))).toEqual([
      `  cache       Warning: optimizations.android.casToolchain in ${file} could not be used: ${manifest} names no ` +
        'executable clang, clangxx, lld, ar, ranlib. Android builds fall back to ccache when it is available.',
    ]);
  },
);

test('CAS Release builds skip legacy providers that cannot key compiler identity', async () => {
  const previous = process.env.STIM_ANDROID_CAS_TOOLCHAIN;
  const { manifest } = writeCasToolchain(home);
  process.env.STIM_ANDROID_CAS_TOOLCHAIN = manifest;
  try {
    const h = harness({
      variant: 'release',
      loadProvider: never('legacy provider'),
      resolveRemoteBuild: never('legacy lookup'),
      uploadRemoteBuild: never('legacy upload'),
    });
    expect((await h.run()).ok).toBe(true);
    expect(h.calls.storeCached[0]?.[1]).toMatch(/apple-cas-/);
  } finally {
    if (previous === undefined) delete process.env.STIM_ANDROID_CAS_TOOLCHAIN;
    else process.env.STIM_ANDROID_CAS_TOOLCHAIN = previous;
  }
});

describe('Metro prefetch', () => {
  test.each([null, '/custom.bundle?platform=android&dev=true'])(
    'starts before native work without waiting for the bundle: %s',
    async (bundleUrl) => {
      let warming = false;
      const h = harness({
        resolveSettingsFor: () =>
          bundleUrl ? { metro: { warmupUrl: { android: bundleUrl, ios: '/other.bundle?platform=ios' } } } : {},
        warmMetro: (args: unknown) => {
          expect(args).toMatchObject({
            port: 8082,
            platform: 'android',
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
          return androidFingerprint(FINGERPRINT);
        },
      });
      expect((await h.run()).ok).toBe(true);
      expect(h.calls.verify[0]).toMatchObject({ requireBundleResponse: true });
    },
  );

  test('disabling warmup still verifies Metro and completes the native run', async () => {
    const warmMetro = vi.fn<() => Promise<void>>(async () => {});
    const h = harness({ warmMetro, resolveSettingsFor: () => ({ optimizations: { metroWarmup: false } }) });
    expect((await h.run()).ok).toBe(true);
    expect(warmMetro).not.toHaveBeenCalled();
    expect(h.calls.metro).toHaveLength(1);
    expect(h.calls.verify).toHaveLength(1);
  });

  test.each([{ variant: 'release' }, { metroCheck: false }, { resolveMetro: async () => ({ missing: true }) }])(
    'skips prefetch when Metro is skipped or refused: %j',
    async (options) => {
      const warmMetro = vi.fn<() => Promise<void>>(async () => {});
      const h = harness({ ...options, warmMetro });
      await h.run();
      expect(warmMetro).not.toHaveBeenCalled();
    },
  );
});

describe('EAS development builds', () => {
  function expoProject() {
    writeFileSync(join(root, 'app.json'), JSON.stringify({ expo: { name: 'Fixture', slug: 'fixture' } }));
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'app', dependencies: { expo: '55.0.0', 'react-native': '0.83.0' } }),
    );
  }

  test.each(['default', 'phone'])('installs the EAS APK in slot %s without a local build', async (slot) => {
    expoProject();
    const path = fakeApk();
    const resolveEasDevelopmentBuild = vi.fn<
      NonNullable<NonNullable<Parameters<typeof runAndroid>[0]>['resolveEasDevelopmentBuild']>
    >(async () => ({
      ok: true as const,
      path,
      fingerprint: 'eas-fingerprint',
      cacheKey: 'eas-key',
      cacheHit: 'remote' as const,
    }));
    const { run, calls, stdout } = harness({
      json: true,
      slot,
      easProfile: 'development',
      resolveEasDevelopmentBuild,
      resolveDevClientScheme: async () => 'exp+fixture',
      resolveSettingsFor: () => ({ android: { variant: 'productionRelease' } }),
    });
    const result = await run();
    expect(result.ok).toBe(true);
    expect(resolveEasDevelopmentBuild).toHaveBeenCalledWith(
      expect.objectContaining({ platform: 'android', profile: 'development' }),
    );
    expect(calls.ensureDevice[0]).toMatchObject(slot === 'default' ? {} : { slot });
    expect(calls.install[0]).toMatchObject({ apkPath: path, serial: 'emulator-5584' });
    expect(calls.launch[0]).toMatchObject({ metroPort: 8082, devClientScheme: 'exp+fixture' });
    expect(JSON.parse(stdout[0]!)).toMatchObject({
      fingerprint: 'eas-fingerprint',
      cacheKey: 'eas-key',
      cacheHit: 'remote',
      launched: true,
    });
    for (const list of [
      calls.fingerprint,
      calls.resolveCached,
      calls.loadProvider,
      calls.prebuild,
      calls.build,
      calls.uploadRemoteBuild,
    ])
      expect(list).toHaveLength(0);
  });

  test('remote.easBuildFallback installs an EAS APK when no build slot is free, and records it', async () => {
    expoProject();
    const path = fakeApk();
    const buildOnEas = vi.spyOn(easBuild, 'buildOnEas').mockResolvedValue({
      ok: true,
      path,
      fingerprint: 'eas-fingerprint',
      cacheKey: 'eas-key',
      buildId: 'eas-build-1',
      started: true,
    });
    const { run, calls, stdout, stderr } = harness({
      json: true,
      resolveDevClientScheme: async () => 'exp+fixture',
      resolveSettingsFor: () => ({ remote: { easBuildFallback: 'development' } }),
      getLimits: () => ({ maxBuilds: 1, maxDevices: 0 }),
      acquireSlot: async (args: Record<string, unknown>) => {
        if (args.ceilingMs === 0) throw new BuildSlotCapacityError('all 1 build slots are taken', 'retry');
        return { acquired: true, unlimited: true };
      },
    });
    const result = await run();
    expect(result.ok).toBe(true);
    expect(buildOnEas).toHaveBeenCalledWith(expect.objectContaining({ platform: 'android', profile: 'development' }));
    expect(stderr.join('\n')).toContain('-> building on EAS Build with profile development (remote.easBuildFallback)');
    expect(calls.build).toHaveLength(0);
    expect(calls.install[0]).toMatchObject({ apkPath: path });
    expect(JSON.parse(stdout[0] ?? '')).toMatchObject({ builtOn: 'eas', offloadedTo: 'eas', cacheKey: 'eas-key' });
  });

  test('a miss refuses before creating an emulator or compiling locally', async () => {
    expoProject();
    rmSync(join(home, 'sdk'), { recursive: true });
    const { run, calls } = harness({
      easProfile: 'development',
      resolveEasDevelopmentBuild: async () => ({
        ok: false,
        code: 'STIM_EAS_BUILD_MISSING',
        message: 'No match',
        remedy: 'Run the approved EAS command.',
      }),
    });
    expect(await run()).toMatchObject({ ok: false, error: { code: 'STIM_EAS_BUILD_MISSING' } });
    for (const list of [calls.ensureDevice, calls.booted, calls.install, calls.build]) expect(list).toHaveLength(0);
  });

  test('installs the EAS APK on a physical device without creating or building an emulator', async () => {
    expoProject();
    const path = fakeApk();
    const { run, calls } = harness({
      device: 'RFCR7081Q9L',
      easProfile: 'development',
      listDevices: async () => ({ emulators: [], physical: [{ serial: 'RFCR7081Q9L' }], unhealthy: [] }),
      deviceModel: async () => 'SM-G996W',
      isEmulatorDevice: async () => false,
      resolveEasDevelopmentBuild: async () => ({
        ok: true,
        path,
        fingerprint: 'eas-fingerprint',
        cacheKey: 'eas-key',
        cacheHit: 'remote',
      }),
    });
    expect((await run()).ok).toBe(true);
    expect(calls.install[0]).toMatchObject({ apkPath: path, serial: 'RFCR7081Q9L' });
    for (const list of [calls.ensureDevice, calls.booted, calls.build, calls.fingerprint]) expect(list).toHaveLength(0);
  });

  test('conflicting local selectors refuse before querying EAS', async () => {
    expoProject();
    const { run } = harness({ easProfile: 'development', variant: 'debug' });
    expect(await run()).toMatchObject({ ok: false, error: { code: 'STIM_BAD_ARG' } });
  });

  test.each([
    { device: '' },
    { device: true, remoteDevice: 'eas' as const },
    { device: true, wait: 'invalid' },
    { device: true, systemImage: '' },
  ])('invalid device options refuse before EAS uploads or downloads: %j', async (options) => {
    expoProject();
    const resolveEasDevelopmentBuild = vi.fn<() => Promise<null>>(async () => null);
    const { run } = harness({ ...options, easProfile: 'development', resolveEasDevelopmentBuild });
    expect(await run()).toMatchObject({ ok: false, error: { code: 'STIM_BAD_ARG' } });
    expect(resolveEasDevelopmentBuild).not.toHaveBeenCalled();
  });
});

test('a named Android run scopes allocation, launch verification and collector startup', async () => {
  const h = harness({ slot: 'phone', json: true });
  const result = await h.run();
  expect(result.ok).toBe(true);
  expect(h.calls.ensureDevice[0]).toMatchObject({ slot: 'phone' });
  expect(h.calls.booted[0]).toMatchObject({ projectPath: root, slot: 'phone' });
  expect(h.calls.verify[0]).toMatchObject({ slot: 'phone' });
  expect(h.calls.logStarts.some((call) => call.slot === 'phone')).toBe(true);
  const facts = JSON.parse(h.stdout.at(-1)!);
  expect(facts.slot).toBe('phone');
});

describe('strict remote machine selection', () => {
  const strictChoice = {
    machine: 'mini',
    offer: { capacity: {}, warm: { checkout: false, dependencies: false, build: false } },
  } as offloadClient.OffloadChoice;

  beforeEach(() => {
    setExecutor(makeExecutor());
    vi.spyOn(iosDevices, 'simulatorRuntime').mockReturnValue('iOS-27-0');
    vi.spyOn(offloadClient, 'closeOffload').mockImplementation(() => {});
    vi.spyOn(offloadClient, 'offloadCheck').mockReturnValue(async () => ({ capacity: null, problems: [] }));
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
      configureMini();
      const reason = `start: build-busy: ${message}`;
      vi.spyOn(offloadClient, 'chooseBuildMachine').mockImplementation(async ({ onCandidates }) => {
        onCandidates?.([{ machine: 'mini', code: 'unreachable', msg: reason, refusalReason }]);
        return `mini: ${reason}`;
      });
      const result = await harness({ buildMachine: 'mini', build: never('local Gradle') }).run();
      const failure = result.error;
      expect(failure).toMatchObject({ code: 'STIM_OFFLOAD_REFUSED', remedy: expect.stringContaining(remedy) });
      vi.mocked(offloadClient.chooseBuildMachine).mockResolvedValue(strictChoice);
      vi.spyOn(offloadClient, 'offloadBuild').mockResolvedValue({ ok: false, machine: 'mini', reason, refusalReason });
      const started = await harness({ buildMachine: 'mini', build: never('local Gradle') }).run();
      const startFailure = started.error;
      expect(startFailure).toMatchObject({ code: 'STIM_OFFLOAD_REFUSED', remedy: expect.stringContaining(remedy) });
    },
  );

  test.each(['invalid', 'not listed', 'not paired'])(
    'setup refusal %s neither looks up a cache nor records a failed run',
    async (reason) => {
      if (reason === 'not paired') configureMini(false);
      const choose = vi.spyOn(offloadClient, 'chooseBuildMachine');
      const cache = vi.fn<() => never>();
      const build = vi.fn<() => never>();
      const slot = vi.fn<() => never>();
      const recordStats = vi.fn<(_run: StatsRun, _now: number) => RecordStatsResult>();
      const result = await harness({
        buildMachine: reason === 'invalid' ? '' : 'mini',
        resolveCached: cache,
        build,
        acquireSlot: slot,
        recordStats,
      }).run();
      expect(result.error?.code).toBe(reason === 'invalid' ? 'STIM_BAD_ARG' : 'STIM_OFFLOAD_REFUSED');
      expect(cache).not.toHaveBeenCalled();
      expect(choose).not.toHaveBeenCalled();
      expect(build).not.toHaveBeenCalled();
      expect(slot).not.toHaveBeenCalled();
      expect(recordStats).not.toHaveBeenCalled();
      expect(readLastBuilds(readWorkspaceState(root)).android).toBeUndefined();
    },
  );

  test('a named Android worker whose toolchain differs refuses before prebuild changes the checkout', async () => {
    configureMini();
    rmSync(join(home, 'sdk'), { recursive: true });
    rmSync(join(root, 'android'), { recursive: true });
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { expo: '54.0.0' } }));
    writeFileSync(join(root, 'app.json'), JSON.stringify({ expo: { android: { package: 'com.example.app' } } }));
    vi.spyOn(offloadClient, 'offloadCheck').mockImplementation((_root, targets) => async () => {
      expect(await targets()).toMatchObject([{ platform: 'android' }]);
      return {
        capacity: null,
        problems: [
          { code: 'jdk', reason: 'JDK 17 there, JDK 21 here' },
          { code: 'android-sdk', reason: 'Android SDK missing there' },
          { code: 'ndk', reason: 'NDK 27.1 missing there' },
          { code: 'busy', reason: 'busy (load)' },
        ],
      };
    });
    const choose = vi.spyOn(offloadClient, 'chooseBuildMachine').mockResolvedValue('mini: late refusal');
    const marker = join(root, 'prebuild-marker');
    const prebuild = vi.fn<() => Promise<{ ok: true; durationMs: number }>>(async () => {
      writeFileSync(marker, 'mutated');
      return { ok: true, durationMs: 0 };
    });
    const result = await harness({ buildMachine: 'mini', planPrebuildFor: () => 'generate', prebuild }).run();
    expect(result.error).toMatchObject({
      code: 'STIM_OFFLOAD_REFUSED',
      message: 'mini: JDK 17 there, JDK 21 here; Android SDK missing there; NDK 27.1 missing there',
    });
    expect(result.error?.remedy).toContain('JAVA_HOME');
    expect(result.error?.remedy).toContain('sdkmanager');
    expect(prebuild).not.toHaveBeenCalled();
    expect(existsSync(marker)).toBe(false);
    expect(choose).not.toHaveBeenCalled();
    const records = parseNdjsonText(readFileSync(join(workspaceLogsDir(root), 'build-android.ndjson'), 'utf8'));
    expect(records).toContainEqual(
      expect.objectContaining({
        event: 'placement_fallback',
        fallback: expect.objectContaining({ machine: 'mini', msg: expect.stringContaining('JDK 17') }),
      }),
    );
  });

  test.each(['busy', 'disk', 'unreachable'] as const)(
    'a named Android worker that reports %s is checked again after prebuild',
    async (code) => {
      configureMini();
      vi.spyOn(offloadClient, 'offloadCheck').mockReturnValue(async () => ({
        capacity: null,
        problems: [{ code, reason: `early ${code}` }],
      }));
      const order: string[] = [];
      vi.spyOn(offloadClient, 'chooseBuildMachine').mockImplementation(async () => {
        order.push('choose');
        return 'mini: late refusal';
      });
      const result = await harness({
        buildMachine: 'mini',
        planPrebuildFor: () => 'generate',
        prebuild: async () => {
          order.push('prebuild');
          return { ok: true, durationMs: 0 };
        },
        build: never('local Gradle'),
      }).run();
      expect(order).toEqual(['prebuild', 'choose']);
      expect(result.error).toMatchObject({ code: 'STIM_OFFLOAD_REFUSED', message: 'mini: late refusal' });
    },
  );

  test('automatic placement with local excluded refuses remote failure and still permits a cache hit', async () => {
    configureMini();
    writeConfigSetting({ scope: 'machine' }, 'remote.buildPoolDisabled', ['local']);
    vi.spyOn(offloadClient, 'chooseBuildMachine').mockResolvedValue('mini: offline');
    const build = vi.fn<() => never>();
    const slot = vi.fn<() => never>();
    const result = await harness({ buildMachine: 'auto', build, acquireSlot: slot }).run();
    expect(result.error?.code).toBe('STIM_OFFLOAD_REFUSED');
    expect(build).not.toHaveBeenCalled();
    expect(slot).not.toHaveBeenCalled();
    expect((await harness({ buildMachine: 'auto', resolveCached: () => fakeApk(), build }).run()).ok).toBe(true);
    expect(build).not.toHaveBeenCalled();
  });

  test.each([
    ['sync failed', /doctor --fix/],
    [
      'fingerprint-mismatch: the checkout there fingerprints a, here b; differing sources: expoConfig',
      /^(?!.*doctor --fix).*sources that differ/,
    ],
    ['fingerprint-mismatch: The worker resolved a different native artifact identity.', /doctor --fix/],
  ])('remote %s never falls back to Gradle', async (reason, remedy) => {
    configureMini();
    vi.spyOn(offloadClient, 'chooseBuildMachine').mockResolvedValue(strictChoice);
    vi.spyOn(offloadClient, 'offloadBuild').mockResolvedValue({ ok: false, machine: 'mini', reason });
    const build = vi.fn<() => never>();
    const slot = vi.fn<() => never>();
    const result = await harness({ buildMachine: 'mini', build, acquireSlot: slot }).run();
    expect(result.error?.code).toBe('STIM_OFFLOAD_REFUSED');
    expect(result.error?.message).toContain(reason);
    expect(result.error?.remedy).toMatch(remedy);
    expect(build).not.toHaveBeenCalled();
    expect(slot).not.toHaveBeenCalled();
    expect(readLastBuilds(readWorkspaceState(root)).android?.errorCode).toBe('STIM_OFFLOAD_REFUSED');
  });

  function offloadedRelease(artifactPath = fakeApk('app-release.apk')) {
    const choose = vi.spyOn(offloadClient, 'chooseBuildMachine').mockResolvedValue({
      machine: 'mini',
      offer: { capacity: {}, warm: { checkout: false, dependencies: false, build: false } },
    } as offloadClient.OffloadChoice);
    const offload = vi.spyOn(offloadClient, 'offloadBuild').mockResolvedValue({
      ok: true,
      machine: 'mini',
      artifactPath,
      serverKey: 'w'.repeat(43),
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
    return { choose, offload };
  }

  test('a changed full fingerprint refuses Android offload before transfer', async () => {
    configureMini();
    const { choose, offload } = offloadedRelease();
    let observed: unknown;
    offload.mockImplementation(async ({ fingerprintInputs }) => {
      observed = await fingerprintInputs?.();
      return { ok: false, machine: 'mini', reason: 'the native inputs changed before offload' };
    });
    let count = 0;
    const h = harness({
      buildMachine: 'mini',
      fingerprint: async () => androidFingerprint(count++ === 0 ? FINGERPRINT : 'b'.repeat(64)),
      build: vi.fn<() => never>(),
    });
    const result = await h.run();
    expect(observed).toMatchObject({ uncertain: 'the native inputs changed before offload' });
    expect(choose.mock.calls[0]?.[0]).not.toHaveProperty('reactNativeArtifact');
    expect(count).toBe(2);
    expect(result.ok).toBe(false);
    expect(h.calls.storeCached).toEqual([]);
  });

  test('a verified Android peer query reuses its preflight for the worker', async () => {
    configureMini();
    mkdirSync(join(root, '.git'));
    const { choose, offload } = offloadedRelease();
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
    const h = harness({
      buildMachine: 'mini',
      fingerprint: async () => {
        count++;
        return androidFingerprint(FINGERPRINT);
      },
      build: vi.fn<() => never>(),
    });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(choose.mock.calls[0]?.[0]).toHaveProperty('reactNativeArtifact');
    expect(inputs).toMatchObject({ schema: FINGERPRINT_SCHEMA });
    expect(counts).toEqual([2, 2]);
  });

  test('an unverified cache-only Android candidate never queries a peer', async () => {
    configureMini();
    vi.spyOn(offloadClient, 'offloadPlacement').mockReturnValue({
      offload: false,
      code: 'this-mac-free',
      reason: 'fixture',
    });
    const choose = vi.spyOn(offloadClient, 'chooseBuildMachine');
    let count = 0;
    const h = harness({
      fingerprint: async () => androidFingerprint(count++ === 0 ? FINGERPRINT : 'b'.repeat(64)),
    });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(choose).not.toHaveBeenCalled();
    expect(h.calls.build).toHaveLength(1);
  });

  test.each([
    'patch-package --reverse',
    'patch-package --patch-dir --reverse',
    'patch-package --patch-dir "--reverse"',
    'cd vendor && patch-package',
    'cd vendor\npatch-package --patch-dir custom-patches',
    '(patch-package --patch-dir custom-patches)',
    'patch-package --patch-dir vendor*',
    'patch-package --patch-dir vendor-patches>patch.log',
  ])('an unsupported patch invocation never queries a peer or stores an artifact: %s', async (script) => {
    configureMini();
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ dependencies: { expo: '54.0.0' }, scripts: { postinstall: script } }),
    );
    const choose = vi.spyOn(offloadClient, 'chooseBuildMachine');
    const h = harness({
      fingerprint: async () => {
        const result = patches({ project: root, install: root });
        if (!('uncertain' in result)) throw new Error('The patch invocation was unexpectedly accepted.');
        return result;
      },
    });
    expect((await h.run()).ok).toBe(true);
    expect(choose).not.toHaveBeenCalled();
    expect(h.calls.storeCached).toEqual([]);
  });

  test('a Windows-expanded patch directory never queries a peer or stores an artifact', async () => {
    configureMini();
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({
        dependencies: { expo: '54.0.0' },
        scripts: { postinstall: 'patch-package --patch-dir "%PATCH_DIR%"' },
      }),
    );
    const choose = vi.spyOn(offloadClient, 'chooseBuildMachine');
    const h = harness({
      fingerprint: async () => {
        const original = Object.getOwnPropertyDescriptor(process, 'platform');
        try {
          Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
          const result = patches({ project: root, install: root });
          if (!('uncertain' in result)) throw new Error('The expanded patch path was unexpectedly accepted.');
          return result;
        } finally {
          if (original) Object.defineProperty(process, 'platform', original);
        }
      },
    });
    expect((await h.run()).ok).toBe(true);
    expect(choose).not.toHaveBeenCalled();
    expect(h.calls.storeCached).toEqual([]);
  });

  test.each([
    ['plain', false],
    ['plain', true],
    ['class', false],
    ['class', true],
  ] as const)('Android peer preflight preserves %s cleanup refusal when cancelled=%s', async (kind, cancel) => {
    configureMini();
    const choose = vi.spyOn(offloadClient, 'chooseBuildMachine');
    const controller = new AbortController();
    const context = testContext({ signal: controller.signal });
    const diagnostic = vi.fn<() => never>(() => {
      throw new Error('diagnostic output failed');
    });
    const failure =
      kind === 'plain'
        ? { code: 'STIM_CLAIM_UNAVAILABLE', reportCleanup: true, message: 'unverified cleanup' }
        : new WorkspaceProcessCleanupError([], 'unverified cleanup', 'Inspect the child.');
    let count = 0;
    const h = harness({
      context,
      buildMachine: 'mini',
      recordStats: () => {
        throw new Error('stats failed');
      },
      out: (line: string) => {
        if (line.includes('Run statistics could not be recorded')) diagnostic();
      },
      fingerprint: async () => {
        if (count++ === 0) return androidFingerprint(FINGERPRINT);
        if (cancel) controller.abort();
        throw failure;
      },
      build: vi.fn<() => never>(),
    });
    await expect(h.run()).rejects.toBe(failure);
    expect(choose).not.toHaveBeenCalled();
    expect(h.calls.storeCached).toEqual([]);
    expect(diagnostic).toHaveBeenCalledOnce();
  });

  test("a Release miss on a named machine installs its APK and replaces the entry with the worker's bytes", async () => {
    configureMini();
    offloadedRelease();
    const store = vi.fn<(_platform: string, _key: string, path: string, options?: unknown) => string>(
      (_platform, _key, path) => path,
    );
    const build = vi.fn<() => never>();
    const slot = vi.fn<() => never>();
    const h = harness({ buildMachine: 'mini', variant: 'release', storeCached: store, build, acquireSlot: slot });
    expect((await h.run()).ok).toBe(true);
    expect(build).not.toHaveBeenCalled();
    expect(slot).not.toHaveBeenCalled();
    expect(h.calls.swapApk).toHaveLength(0);
    expect(store.mock.calls[0]?.[3]).toMatchObject({ overwrite: true });
    expect(store.mock.calls[0]?.[3]).not.toHaveProperty('assetManifest');
    expect(readLastBuilds(readWorkspaceState(root)).android).toMatchObject({ builtOn: 'mini', status: 'ok' });
  });

  test('a cached APK with no asset list rebuilds on the machine without bundling for a swap', async () => {
    configureMini();
    offloadedRelease();
    const h = harness({
      buildMachine: 'mini',
      variant: 'release',
      resolveCached: () => fakeApk('app-release.apk'),
      storedAssets: () => null,
      build: vi.fn<() => never>(),
    });
    expect((await h.run()).ok).toBe(true);
    expect(h.calls.swapApk).toHaveLength(0);
    expect(offloadClient.offloadBuild).toHaveBeenCalledTimes(1);
    expect(h.stderr.join('\n')).toMatch(/no asset list.*building fresh instead/);
  });

  test.each([
    { variant: null, asks: true, retained: true },
    { variant: 'release', asks: false, retained: false },
  ])('a $variant miss asks machines for an APK built elsewhere: $asks', async ({ variant, asks, retained }) => {
    configureMini();
    if (asks) mkdirSync(join(root, '.git'));
    const { choose, offload } = offloadedRelease();
    await harness({ buildMachine: 'mini', variant, build: vi.fn<() => never>() }).run();
    expect(choose.mock.calls[0]?.[0].reactNativeArtifact !== undefined).toBe(asks);
    expect(offload.mock.calls[0]?.[0].request).toMatchObject({ cacheArtifact: retained });
  });

  test.each([
    { variant: 'release', sent: true },
    { variant: null, sent: false },
  ])('an Expo $variant offload sends the gitignored .env.production: $sent', async ({ variant, sent }) => {
    configureMini();
    const { offload } = offloadedRelease();
    mkdirSync(join(root, '.git'));
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ scripts: { ios: 'expo run:ios' }, dependencies: { expo: '*' } }),
    );
    writeFileSync(join(root, '.env.production'), 'EXPO_PUBLIC_API=https://api.example.com\n');
    await harness({
      buildMachine: 'mini',
      variant,
      fingerprint: async (_root: string, _target: FingerprintTarget, options: { embedMode: string }) =>
        androidFingerprint(FINGERPRINT, {
          inputs:
            options.embedMode === 'production' ? [{ name: '.env.production', kind: 'file', hash: 'a'.repeat(64) }] : [],
        }),
      planPrebuildFor: () => 'none',
      build: vi.fn<() => never>(),
    }).run();
    const inputs = await offload.mock.calls[0]?.[0].fingerprintInputs?.();
    assert(inputs && !('uncertain' in inputs));
    expect(inputs.ignored.includes(join(root, '.env.production'))).toBe(sent);
  });

  test('an unsigned Release APK from the machine is signed here, and the signed APK is what gets stored', async () => {
    configureMini();
    const unsigned = fakeApk('app-release-unsigned.apk');
    offloadedRelease(unsigned);
    mkdirSync(join(root, 'android', 'app'), { recursive: true });
    writeFileSync(join(root, 'android', 'app', 'debug.keystore'), 'key');
    const signApk = vi.fn<NonNullable<ReactNativeAndroidDependencies['signApk']>>(async () => null);
    const store = vi.fn<(_platform: string, _key: string, path: string) => string>((_platform, _key, path) => path);
    const result = await harness({
      buildMachine: 'mini',
      variant: 'release',
      signApk,
      storeCached: store,
      build: vi.fn<() => never>(),
    }).run();
    expect(result.ok).toBe(true);
    expect(signApk.mock.calls[0]?.[0]).toMatchObject({
      input: unsigned,
      output: unsigned.replace('-unsigned.apk', '.apk'),
    });
    expect(store.mock.calls[0]?.[2]).toBe(unsigned.replace('-unsigned.apk', '.apk'));
  });

  test.each([
    { name: 'no build tools', keystore: true, failure: 'no zipalign found under the Android SDK build-tools' },
    { name: 'no keystore', keystore: false, failure: 'no keystore at' },
  ])('$name here refuses an unsigned Release APK without storing it', async ({ keystore, failure }) => {
    configureMini();
    offloadedRelease(fakeApk('app-release-unsigned.apk'));
    if (keystore) {
      mkdirSync(join(root, 'android', 'app'), { recursive: true });
      writeFileSync(join(root, 'android', 'app', 'debug.keystore'), 'key');
    }
    const store = vi.fn<() => never>();
    const result = await harness({
      buildMachine: 'mini',
      variant: 'release',
      signApk: async () => ({ step: 'zipalign' as const, reason: failure }),
      storeCached: store,
      build: vi.fn<() => never>(),
    }).run();
    expect(result.error?.code).toBe('STIM_OFFLOAD_REFUSED');
    expect(result.error?.message).toContain(failure);
    expect(result.error?.remedy).toContain('android.keystore');
    expect(store).not.toHaveBeenCalled();
  });

  test('a worker build stopped by a missing keystore carries the signing remedy', async () => {
    configureMini();
    const reason = 'STIM_BUILD_FAILED: Keystore file not set for signing config release';
    const { offload } = offloadedRelease();
    offload.mockResolvedValue({ ok: false, machine: 'mini', reason });
    const result = await harness({ buildMachine: 'mini', variant: 'release', build: vi.fn<() => never>() }).run();
    expect(result.error?.message).toContain(reason);
    expect(result.error?.remedy).toContain('guard those reads with hasProperty');
  });

  test('a Gradle build that fails on the worker points at its relayed build log', async () => {
    configureMini();
    const { offload } = offloadedRelease();
    offload.mockResolvedValue({ ok: false, machine: 'mini', reason: 'STIM_BUILD_FAILED: Unresolved reference: foo' });
    const result = await harness({ buildMachine: 'mini', build: vi.fn<() => never>() }).run();
    expect(result.error?.remedy).toBe(
      'Fix what the message reports, or what `stim logs --source build` shows from mini when the build wrote output there, then run the same command again, or rerun with --remote-build local.',
    );
  });

  test('a listed paired named cache hit contacts no worker and records no compilation', async () => {
    configureMini();
    writeConfigSetting({ scope: 'machine' }, 'remote.machines', ['mini:7443']);
    const credentials = JSON.parse(readFileSync(buildMachinesFile(), 'utf8'));
    credentials.machines[0].machine = 'mini:7443';
    writeFileSync(buildMachinesFile(), JSON.stringify(credentials));
    const choose = vi.spyOn(offloadClient, 'chooseBuildMachine');
    const build = vi.fn<() => never>();
    expect((await harness({ buildMachine: 'Mini', resolveCached: () => fakeApk(), build }).run()).ok).toBe(true);
    expect(choose).not.toHaveBeenCalled();
    expect(offloadClient.offloadCheck).not.toHaveBeenCalled();
    expect(build).not.toHaveBeenCalled();
    const report = readLastBuilds(readWorkspaceState(root)).android;
    expect(report).toMatchObject({ buildMachine: 'mini:7443', cacheHit: 'local' });
    expect(report?.builtOn).toBeUndefined();
  });

  test.each([null, 'release'])(
    'local overrides a remote setting for %s and records the actual local compile',
    async (variant) => {
      configureMini();
      writeConfigSetting({ scope: 'machine' }, 'remote.build', 'remote');
      const choose = vi.spyOn(offloadClient, 'chooseBuildMachine');
      const h = harness({ buildMachine: 'local', variant });
      expect((await h.run()).ok).toBe(true);
      expect(h.calls.build).toHaveLength(1);
      expect(choose).not.toHaveBeenCalled();
      expect(readLastBuilds(readWorkspaceState(root)).android).toMatchObject({
        buildMachine: 'local',
        builtOn: 'here',
      });
    },
  );

  test('auto with a free slot here builds a Release miss here without asking a machine for a cached APK', async () => {
    configureMini();
    writeConfigSetting({ scope: 'machine' }, 'server.maxLoadPerCore', 100000);
    const choose = vi.spyOn(offloadClient, 'chooseBuildMachine');
    const h = harness({ buildMachine: 'auto', variant: 'release' });
    expect((await h.run()).ok).toBe(true);
    expect(h.calls.build).toHaveLength(1);
    expect(choose).not.toHaveBeenCalled();
    expect(readLastBuilds(readWorkspaceState(root)).android).toMatchObject({ buildMachine: 'auto', builtOn: 'here' });
  });

  test('an unexpected artifact preparation error keeps its existing handling under strict placement', async () => {
    configureMini();
    const error = new Error('unexpected prebuild planning failure');
    const build = vi.fn<() => never>();
    await expect(
      harness({
        buildMachine: 'mini',
        planPrebuildFor: () => {
          throw error;
        },
        build,
      }).run(),
    ).rejects.toBe(error);
    expect(build).not.toHaveBeenCalled();
  });

  test.each(['stored', 'store failure', 'checkout changed', 'cancelled'])(
    'a strict fetched artifact is %s without a local compile',
    async (scenario) => {
      configureMini();
      const choice = {
        machine: 'mini',
        offer: { capacity: {}, warm: { checkout: false, dependencies: false, build: false } },
      } as offloadClient.OffloadChoice;
      vi.spyOn(offloadClient, 'chooseBuildMachine').mockResolvedValue(choice);
      const artifactPath = fakeApk();
      let built = false;
      vi.spyOn(offloadClient, 'offloadBuild').mockImplementation(async ({ onEnter }) => {
        onEnter('compile');
        built = true;
        mkdirSync(join(workspaceDir(root), 'offload', 'android'), { recursive: true });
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
      const controller = new AbortController();
      const context = testContext({ signal: controller.signal });
      const compile = vi.fn<() => never>();
      const slot = vi.fn<() => never>();
      const store = vi.fn<(_platform: string, _key: string, path: string) => string>((_platform, _key, path) => {
        if (scenario === 'store failure') throw new Error('disk full');
        if (scenario === 'cancelled') {
          controller.abort('SIGINT');
          throw new Error('copy stopped');
        }
        return path;
      });
      const fingerprint = async () =>
        androidFingerprint(scenario === 'checkout changed' && built ? 'b'.repeat(64) : FINGERPRINT);
      const h = harness({
        context,
        json: true,
        buildMachine: 'mini',
        fingerprint,
        storeCached: store,
        build: compile,
        acquireSlot: slot,
      });
      const result =
        scenario === 'cancelled'
          ? await withNativeBuildRun(context, root, { command: 'android', platform: 'android' }, () => h.run(), {
              write: () => {},
            })
          : await h.run();
      expect(result.ok).toBe(scenario === 'stored');
      expect(result.error?.code).toBe(
        scenario === 'stored' ? undefined : scenario === 'cancelled' ? 'STIM_CANCELLED' : 'STIM_OFFLOAD_REFUSED',
      );
      expect(result.error?.message ?? '').toContain(
        scenario === 'stored' || scenario === 'cancelled'
          ? ''
          : scenario === 'store failure'
            ? 'disk full'
            : 'checkout here changed',
      );
      expect(compile).not.toHaveBeenCalled();
      expect(slot).not.toHaveBeenCalled();
      expect(h.stdout).toHaveLength(1);
      expect(existsSync(join(workspaceDir(root), 'offload', 'android'))).toBe(false);
      const report = readLastBuilds(readWorkspaceState(root)).android;
      expect(report).toMatchObject({
        buildMachine: 'mini',
        builtOn: 'mini',
        status: scenario === 'stored' ? 'ok' : 'failed',
      });
      expect(store).toHaveBeenCalledTimes(scenario === 'checkout changed' ? 0 : 1);
    },
  );

  test('an offloaded hosted Android build carries its handoff through artifact caching into delivery', async () => {
    configureMini();
    const handoff = {
      serverKey: 'KKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKA',
      token: 'a'.repeat(64),
      sha256: 'b'.repeat(64),
    };
    vi.spyOn(offloadClient, 'chooseBuildMachine').mockResolvedValue({
      machine: 'mini',
      offer: { capacity: {}, warm: { checkout: false, dependencies: false, build: false } },
    } as offloadClient.OffloadChoice);
    vi.spyOn(offloadClient, 'offloadBuild').mockResolvedValue({
      ok: true,
      machine: 'mini',
      artifactPath: fakeApk(),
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
    const device = {
      avdName: 'stim-private',
      serial: 'emulator-5554',
      consolePort: 5554,
      deviceProfile: 'pixel_6',
      systemImage: 'system-images;android-30;google_apis;arm64-v8a',
      architecture: 'arm64-v8a' as const,
    };
    const placement = {
      machine: 'mini',
      selected: 'mini',
      session: '12345678-1234-1234-1234-123456789abc',
      appAttempt: 'app',
      device,
      agent: { driver: 'none' as const, setting: 'hosting.agentDriver' as const },
    };
    const deliveries: unknown[] = [];
    const storedWith: unknown[] = [];
    const h = harness({
      remoteDevice: 'mini',
      buildMachine: 'mini',
      json: true,
      prepareHostedAndroid: async () => ({
        host: { machine: 'mini', connection: { close: () => {} } },
        choice: device,
        session: null,
      }),
      storeCached: (_platform: string, _key: string, path: string, options: unknown) => {
        storedWith.push(options);
        return path;
      },
      build: never('local build'),
      placeHostedAndroid: async (
        _target: unknown,
        args: { handoff?: offloadClient.BuildHandoff | null; reserved: (value: typeof placement) => void },
      ) => {
        deliveries.push(args.handoff);
        args.reserved(placement);
        return { placement, launched: 'unverified' };
      },
    });
    expect((await h.run()).ok).toBe(true);
    expect(deliveries).toEqual([handoff]);
    expect(storedWith).toEqual([expect.objectContaining({ origin: { machine: 'mini', serverKey: 'w'.repeat(43) } })]);
    expect(h.calls.build).toEqual([]);
  });
});

describe('named Android hosting placement', () => {
  afterEach(() => vi.restoreAllMocks());
  const session = '12345678-1234-1234-1234-123456789abc';
  const hostDevice = {
    avdName: 'stim-host-private',
    serial: 'emulator-5554',
    consolePort: 5554,
    deviceProfile: 'pixel_7',
    systemImage: 'system-images;android-30;google_apis;x86_64',
    architecture: 'x86_64' as const,
  };
  const placement = {
    machine: 'mini',
    selected: 'mini',
    session,
    appAttempt: 'app',
    device: hostDevice,
    agent: { driver: 'none' as const, setting: 'hosting.agentDriver' as const },
  };

  test.each([false, true])(
    'auto no-wait chooses hosted admission or the local capacity refusal: %s',
    async (admits) => {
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
        choice: hostDevice,
        session: null,
      };
      const baseline = lastBuildRecord({
        fingerprint: 'previous',
        cacheKey: 'previous-key',
        status: 'ok',
        startedAt: '2026-10-06T12:00:00Z',
      });
      writeWorkspaceState(root, { lastAndroidBuild: baseline });
      const checkBudget = vi.fn<() => Promise<{ refusal: null }>>(async () => ({
        refusal: null,
      }));
      const h = harness({
        remoteDevice: 'auto',
        json: true,
        wait: false,
        automaticDevicePlacement: (args: Parameters<typeof automaticDevicePlacement>[0]) =>
          automaticDevicePlacement(args, {
            machines: () => ['mini'],
            peek: () => ({ count: 3, max: 3, queued: 1, localLive: false }),
            capacity: () => ({ cpus: 4, loadPerCore: 3, maxLoadPerCore: 2, builds: 0, maxBuilds: 0 }),
            memory: () => 'normal',
            probe: async (machine) =>
              admits
                ? {
                    target,
                    probe: {
                      machine,
                      offer: {
                        platform: 'android',
                        choice: hostDevice,
                        declined: null,
                        capacity: { available: 1 },
                        resources: { loadPerCore: 0.5, memoryFreeBytes: 100, memoryPressure: 'normal' },
                      },
                    },
                  }
                : { probe: { machine, failure: 'declined: occupied' } },
          }),
        checkBudget,
        checkCapacity: async () => ({ code: 'STIM_AT_CAPACITY', message: '3/3 devices in use', remedy: 'stim stop' }),
        placeHostedAndroid: async (_target: unknown, args: { reserved: (value: typeof placement) => void }) => {
          const hosted = { ...placement, selected: 'auto', reason: target.selection!.reason };
          args.reserved(hosted);
          return { placement: hosted, launched: 'unverified' };
        },
      });
      const result = await h.run();
      expect(result.ok).toBe(admits);
      expect(admits ? result.facts : result.error).toMatchObject(
        admits
          ? { devicePlacement: { decision: 'hosted', machine: 'mini' }, host: { selected: 'auto' } }
          : { code: 'STIM_AT_CAPACITY' },
      );
      expect(checkBudget).toHaveBeenCalledTimes(admits ? 0 : 1);
      const builtRecord = expect.objectContaining({ status: 'ok' });
      const history = expect.any(Object);
      expect(readWorkspaceState(root)?.lastAndroidBuild).toEqual(admits ? builtRecord : baseline);
      expect(readWorkspaceState(root)?.buildHistory).toEqual(admits ? history : undefined);
      const state = readWorkspaceState(root);
      expect(readLastBuilds(state).android?.status).toBe('ok');
      expect(readBuildHistory(state).android?.[0]?.result).toBe(admits ? 'succeeded' : undefined);
      expect(readWorkspaceState(root)?.android).toMatchObject({
        devicePlacement: { decision: admits ? 'hosted' : 'local' },
      });
      expect(h.calls.ensureDevice).toEqual([]);
    },
  );

  test.each([{ systemImage: '   ' }, { deviceProfile: 'unknown-profile' }])(
    'auto validates %j before probing or reclaiming',
    async (flags) => {
      const automatic = vi.fn<typeof automaticDevicePlacement>();
      const budget = vi.fn<() => Promise<{ refusal: null }>>(async () => ({
        refusal: null,
      }));
      const h = harness({
        remoteDevice: 'auto',
        json: true,
        ...flags,
        listDeviceProfiles: () => ['pixel_7'],
        automaticDevicePlacement: automatic,
        checkBudget: budget,
      });
      expect((await h.run()).error?.code).toBe('STIM_BAD_ARG');
      expect(automatic).not.toHaveBeenCalled();
      expect(budget).not.toHaveBeenCalled();
      expect(h.calls.ensureDevice).toEqual([]);
    },
  );

  test('--device with auto refuses before placement', async () => {
    const automatic = vi.fn<typeof automaticDevicePlacement>();
    const h = harness({ remoteDevice: 'auto', device: true, json: true, automaticDevicePlacement: automatic });
    expect((await h.run()).error?.code).toBe('STIM_BAD_ARG');
    expect(automatic).not.toHaveBeenCalled();
  });

  test('an auto budget refusal keeps the build baseline and creates no failed history', async () => {
    const baseline = lastBuildRecord({
      startedAt: '2026-10-06T12:00:00Z',
      fingerprint: 'previous',
      cacheKey: 'previous-key',
      status: 'ok',
    });
    writeWorkspaceState(root, { lastAndroidBuild: baseline });
    const h = harness({
      remoteDevice: 'auto',
      json: true,
      automaticDevicePlacement: (args: Parameters<typeof automaticDevicePlacement>[0]) =>
        automaticDevicePlacement(args, {
          machines: () => [],
          peek: () => ({ count: 0, max: 3, queued: 0, localLive: false }),
          capacity: () => ({ cpus: 4, loadPerCore: 1, maxLoadPerCore: 2, builds: 0, maxBuilds: 0 }),
          memory: () => 'normal',
          budget: async () => 'disk shortfall',
        }),
      checkBudget: async () => ({
        refusal: { code: 'STIM_LOW_DISK', message: 'disk shortfall', remedy: 'Free disk space.' },
      }),
    });
    expect((await h.run()).error?.code).toBe('STIM_LOW_DISK');
    expect(readWorkspaceState(root)?.lastAndroidBuild).toEqual(baseline);
    expect(readWorkspaceState(root)?.buildHistory).toBeUndefined();
    expect(readWorkspaceState(root)?.android).toMatchObject({ devicePlacement: { decision: 'local' } });
  });

  test('auto preserves the remedy on a placement refusal', async () => {
    const h = harness({
      remoteDevice: 'auto',
      json: true,
      automaticDevicePlacement: async () => {
        throw Object.assign(new Error('unreadable hosted record'), {
          code: 'STIM_HOSTING_REFUSED',
          remedy: 'Restore the record then run stim stop.',
        });
      },
    });
    expect((await h.run()).error?.remedy).toBe('Restore the record then run stim stop.');
  });

  test('android.remote auto keeps a live local slot and records the local decision', async () => {
    let budgetChecks = 0;
    writeConfigSetting({ scope: 'workspace', projectPath: root }, 'android', { remote: 'auto' });
    const h = harness({
      json: true,
      automaticDevicePlacement: (args: Parameters<typeof automaticDevicePlacement>[0]) =>
        automaticDevicePlacement(args, {
          machines: () => [],
          peek: () => ({ count: 1, max: 3, queued: 0, localLive: true }),
        }),
      checkBudget: async () => {
        budgetChecks += 1;
        return { refusal: null };
      },
    });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(budgetChecks).toBe(1);
    expect(result.facts?.devicePlacement).toEqual({ decision: 'local', reason: "this workspace's device runs here" });
    expect(readLastBuilds(readWorkspaceState(root)).android?.devicePlacement).toMatchObject({ decision: 'local' });
    expect(readWorkspaceState(root)?.android).toMatchObject({ devicePlacement: { decision: 'local' } });
  });
  test.each(['physical', 'no Metro', 'different host', 'local running', 'unreadable slot'])(
    'refuses %s before preparing or building a device',
    async (kind) => {
      if (kind === 'different host')
        writeWorkspaceState(root, { android: { host: { ...placement, machine: 'other' } } });
      if (kind === 'local running')
        upsertProject(root, { platforms: { android: { owned: true, avdName: 'stim-local' } } });
      if (kind === 'unreadable slot')
        writeWorkspaceState(root, { android: { host: { machine: 'mini', session: '' } } });
      const h = harness({
        json: true,
        remoteDevice: 'mini',
        ...(kind === 'physical' ? { device: true } : {}),
        ...(kind === 'no Metro' ? { metroCheck: false } : {}),
        prepareHostedAndroid: never('hosting prepare'),
      });
      const result = await h.run();
      expect(result.error?.code).toBe(kind === 'unreadable slot' ? 'STIM_HOSTING_REFUSED' : 'STIM_BAD_ARG');
      expect(h.calls.build).toEqual([]);
      expect(h.calls.ensureDevice).toEqual([]);
      expect(h.calls.booted).toEqual([]);
    },
  );

  test.each(['verified', 'requested', 'no evidence', 'release'])(
    'builds for the offered ABI and records %s launch evidence without local adb',
    async (evidence) => {
      const order: string[] = [];
      const links = { desktop: 'https://stim.appandflow.com/open?v=1&machine=fixture&workspace=fixture' };
      vi.spyOn(desktopLinks, 'workspaceLinks').mockResolvedValue(links);
      const delivered = {
        ...placement,
        agent: {
          driver: 'agent-device',
          remoteConfig: '/tmp/host-config',
          command: 'agent-device <command> --remote-config /tmp/host-config',
        },
      };
      const h = harness({
        json: evidence !== 'release',
        remoteDevice: 'mini',
        variant: evidence === 'release' ? 'release' : 'debug',
        progress: { ...NO_BUILD_PROGRESS, durations: () => ({ install: 1000 }) },
        systemImage: hostDevice.systemImage,
        deviceProfile: 'pixel_7',
        prepareHostedAndroid: async (_machine: string, selectors: unknown) => {
          expect(selectors).toEqual({ systemImage: hostDevice.systemImage, deviceProfile: 'pixel_7' });
          order.push('offer');
          return { host: { machine: 'mini' }, choice: hostDevice, session: null };
        },
        placeHostedAndroid: async (
          _target: unknown,
          args: { reserved: (value: typeof delivered) => void; bundle: string; metroPort: number | null },
        ) => {
          order.push('reserve');
          expect(args.bundle).toBe(fakeApk());
          args.reserved(delivered);
          return { placement: delivered, launched: evidence === 'release' ? true : 'unverified' };
        },
        build: async (args) => {
          order.push('build');
          vi.advanceTimersByTime(1000);
          expect(args.abi).toBe('x86_64');
          return makeAndroidBuildSuccess({ apkPath: fakeApk() });
        },
        verifyLaunched: async () => ({ verified: evidence === 'verified', requested: evidence === 'requested' }),
        install: never('local install'),
        launch: never('local launch'),
        launchRelease: never('local release launch'),
      });
      const result = await h.run();
      expect(result.ok).toBe(true);
      expect(result.facts?.devicePlacement).toMatchObject({ decision: 'hosted', machine: 'mini' });
      const output = h.stdout.join('\n') + h.stderr.join('\n');
      expect(output).toContain(delivered.agent.command);
      expect(output).toContain(links.desktop);
      expect(output).not.toContain('AGENT_DEVICE_STATE_DIR=');
      expect(order).toEqual(['offer', 'build', 'reserve']);
      expect(result.facts?.launched).toBe(
        evidence === 'release' || evidence === 'verified' ? true : evidence === 'requested' ? 'bundling' : 'unverified',
      );
      expect(result.facts?.host?.device?.name).toBe('pixel_7 (API 30)');
      expect(result.facts?.cacheKey).toContain('x86-64');
      const stats = readStats().record;
      expect(stats?.machine.android?.runs).toBe(1);
      expect(stats?.history).toBeUndefined();
      expect(result.facts?.serial).not.toBe(hostDevice.serial);
      expect(result.facts?.avdName).not.toBe(hostDevice.avdName);
      expect(getProject(root)?.platforms?.android).toBeUndefined();
      expect(readWorkspaceState(root)?.android).toMatchObject({ host: delivered });
      expect(h.calls.ensureDevice).toEqual([]);
      expect(h.calls.booted).toEqual([]);
      expect(h.calls.logStarts).toEqual([]);
    },
  );

  test("a hosted debug launch waits for the app's readiness in the host's copied device log and checks its process", async () => {
    let at = 1000;
    const copied = () => at - 3000;
    const stop = vi.fn<() => void>();
    const processAlive = vi.fn<() => Promise<boolean>>(async () => true);
    const readiness = (ts: number, state: string) => ({
      ts,
      src: 'device',
      platform: 'android',
      level: 'info',
      msg: `[stim:readiness] ${state}`,
    });
    const h = harness({
      json: true,
      remoteDevice: 'mini',
      prepareHostedAndroid: async () => ({ host: { machine: 'mini' }, choice: hostDevice, session: null }),
      placeHostedAndroid: async (_target: unknown, args: { reserved: (value: typeof placement) => void }) => {
        args.reserved(placement);
        return { placement, launched: 'unverified' };
      },
      build: async () => makeAndroidBuildSuccess({ apkPath: fakeApk() }),
      followHostedLaunchLogs: () => ({
        readDeviceRecords: () => [readiness(1500, 'pending'), readiness(6000, 'ready')].filter((r) => r.ts <= copied()),
        readNativeCrashes: () => [],
        deviceLogsThrough: copied,
        processAlive,
        stop,
      }),
      verifyLaunched: (args: Parameters<typeof verifyLaunch>[0]) =>
        verifyLaunch({
          ...args,
          since: 1000,
          now: () => at,
          sleep: async (ms) => {
            at += ms;
          },
          readRecords: () => [
            { ts: 1000, src: 'metro', platform: 'android', event: 'bundle_response_started', requestId: 'app' },
            { ts: 1200, src: 'metro', platform: 'android', event: 'bundle_response_finished', requestId: 'app' },
          ],
        }),
    });
    const result = await h.run();
    expect(h.stderr.join('\n')).toContain('waiting for app readiness');
    expect(h.stderr.join('\n')).toContain('app reported ready');
    expect(result.facts?.launched).toBe(true);
    expect(stop).toHaveBeenCalledOnce();
    expect(processAlive).toHaveBeenCalled();
  });

  test.each([
    { verified: true, event: 'launch_verified', level: 'info' },
    { verified: false, event: 'launch_unverified', level: 'warn' },
  ])(
    'a hosted launch writes its launch window so logs --errors shows only the latest attempt: $event',
    async ({ verified, event, level }) => {
      const h = harness({
        json: true,
        remoteDevice: 'mini',
        prepareHostedAndroid: async () => ({ host: { machine: 'mini' }, choice: hostDevice, session: null }),
        placeHostedAndroid: async (_target: unknown, args: { reserved: (value: typeof placement) => void }) => {
          args.reserved(placement);
          return { placement, launched: 'unverified' };
        },
        build: async () => makeAndroidBuildSuccess({ apkPath: fakeApk() }),
        verifyLaunched: async () => (verified ? { verified: true, waitedMs: 10 } : { verified: false, timedOut: true }),
      });
      await h.run();
      const logsDir = workspaceLogsDir(root);
      const records = parseNdjsonText(readFileSync(join(logsDir, 'build-android.ndjson'), 'utf-8'));
      const marker = records.find((r) => r.marker === true);
      expect(marker).toMatchObject({
        event: 'launch_attempt',
        platform: 'android',
        slot: 'default',
        remote: true,
        host: 'mini',
      });
      expect(records.filter((r) => String(r.event).startsWith('launch_')).map((r) => [r.event, r.level])).toEqual([
        ['launch_attempt', 'info'],
        [event, level],
      ]);
      const client = (ts: number, msg: string) => ({ ts, src: 'client', platform: 'android', level: 'error', msg });
      const launchTs = Number(marker?.ts);
      writeFileSync(
        join(logsDir, 'client.ndjson'),
        [client(launchTs - 1000, 'before'), client(launchTs + 1000, 'after')].map((r) => JSON.stringify(r)).join('\n') +
          '\n',
      );
      for (const slot of [undefined, 'default'])
        expect(queryLogs({ dir: logsDir, slot, errorsOnly: true }).map((r) => r.msg)).toEqual(['after']);
    },
  );

  test('a hosted placement that fails after the device is ready still leaves the launch marker', async () => {
    const h = harness({
      json: true,
      remoteDevice: 'mini',
      prepareHostedAndroid: async () => ({ host: { machine: 'mini' }, choice: hostDevice, session: null }),
      placeHostedAndroid: async (_target: unknown, args: { reserved: (value: unknown) => unknown }) => {
        await args.reserved({ ...placement, device: undefined });
        await args.reserved(placement);
        throw Object.assign(new Error('launch failed'), { code: 'STIM_HOSTING_REFUSED' });
      },
      build: async () => makeAndroidBuildSuccess({ apkPath: fakeApk() }),
    });
    const result = await h.run();
    expect(result.ok).toBe(false);
    const records = parseNdjsonText(readFileSync(join(workspaceLogsDir(root), 'build-android.ndjson'), 'utf-8'));
    expect(records.filter((r) => r.marker === true)).toMatchObject([
      { event: 'launch_attempt', remote: true, host: 'mini', deviceId: placement.session },
    ]);
  });

  test('a hosted native crash names the hosted rerun command', async () => {
    const h = harness({
      json: true,
      remoteDevice: 'mini',
      prepareHostedAndroid: async () => ({ host: { machine: 'mini' }, choice: hostDevice, session: null }),
      placeHostedAndroid: async (_target: unknown, args: { reserved: (value: typeof placement) => void }) => {
        args.reserved(placement);
        return { placement, launched: 'unverified' };
      },
      build: async () => makeAndroidBuildSuccess({ apkPath: fakeApk() }),
      verifyLaunched: async () => ({
        verified: false,
        fatal: true,
        processAlive: null,
        waitedMs: 1500,
        mode: null,
        errors: [
          {
            ts: 2000,
            src: 'device',
            platform: 'android',
            level: 'fatal',
            event: 'native_crash',
            msg: 'FATAL EXCEPTION: main',
          },
        ],
      }),
    });
    const result = await h.run();
    expect(result.ok).toBe(false);
    expect(h.stderr.join('\n')).toContain('run `stim android --remote mini` again');
  });

  test('a hosted launch failure after the build records the build as failed with its code', async () => {
    const h = harness({
      json: true,
      remoteDevice: 'mini',
      prepareHostedAndroid: async () => ({ host: { machine: 'mini' }, choice: hostDevice, session: null }),
      placeHostedAndroid: async (_target: unknown, args: { reserved: (value: typeof placement) => void }) => {
        args.reserved(placement);
        return { placement, launched: 'unverified' };
      },
      build: async () => makeAndroidBuildSuccess({ apkPath: fakeApk() }),
      verifyLaunched: async () => ({ fatal: true }),
      install: never('local install'),
    });
    expect((await h.run()).error?.code).toBe('STIM_LAUNCH_FAILED');
    const state = readWorkspaceState(root);
    expect(readLastBuilds(state).android).toMatchObject({ status: 'failed', errorCode: 'STIM_LAUNCH_FAILED' });
    expect(readBuildHistory(state).android?.[0]).toMatchObject({ result: 'failed', errorCode: 'STIM_LAUNCH_FAILED' });
  });

  test('a host refusal keeps placement and never falls back to a local build', async () => {
    writeWorkspaceState(root, { android: { host: placement } });
    const h = harness({
      json: true,
      remoteDevice: 'mini',
      prepareHostedAndroid: async () => {
        throw Object.assign(new Error('mini declined'), { code: 'STIM_HOSTING_REFUSED' });
      },
    });
    expect((await h.run()).error?.code).toBe('STIM_HOSTING_REFUSED');
    expect(h.calls.build).toEqual([]);
    expect(h.calls.ensureDevice).toEqual([]);
    expect(readWorkspaceState(root)?.android).toMatchObject({ host: placement });
  });

  test('a host offer selects arm64-v8a without a local device or selector', async () => {
    const offered = {
      ...hostDevice,
      architecture: 'arm64-v8a' as const,
      systemImage: 'system-images;android-30;google_apis;arm64-v8a',
    };
    const h = harness({
      remoteDevice: 'mini',
      prepareHostedAndroid: async () => ({ host: { machine: 'mini' }, choice: offered, session: null }),
      placeHostedAndroid: async () => ({ placement: { ...placement, device: offered }, launched: 'unverified' }),
      verifyLaunched: async () => ({ verified: true }),
      install: never('local install'),
      launch: never('local launch'),
    });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(h.calls.build[0]?.abi).toBe('arm64-v8a');
    expect(result.facts?.cacheKey).toContain('arm64-v8a');
  });

  test('Ctrl-C during hosted launch readiness records a cancelled run', async () => {
    const controller = new AbortController();
    const context = testContext({ signal: controller.signal });
    const h = harness({
      context,
      json: true,
      remoteDevice: 'mini',
      prepareHostedAndroid: async () => ({ host: { machine: 'mini' }, choice: hostDevice, session: null }),
      placeHostedAndroid: async () => ({ placement, launched: 'unverified' }),
      verifyLaunched: ({ signal }: Parameters<typeof verifyLaunch>[0] = {}) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          controller.abort('SIGINT');
        }),
    });
    const result = await withNativeBuildRun(context, root, { command: 'android', platform: 'android' }, () => h.run(), {
      write: () => {},
    });
    expect(result.error?.code).toBe('STIM_CANCELLED');
    expect(h.stdout.map((line) => JSON.parse(line))).toEqual([expect.objectContaining({ code: 'STIM_CANCELLED' })]);
    expect(readLastBuilds(readWorkspaceState(root)).android).toMatchObject({
      status: 'failed',
      errorCode: 'STIM_CANCELLED',
    });
    expect(readBuildLedger().at(-1)).toMatchObject({ platform: 'android', outcome: 'cancelled' });
  });
});

test('stop cancels a remote-only placement wait, which got the run signal and its --wait', async () => {
  const controller = new AbortController();
  const context = testContext({ signal: controller.signal });
  let aborted: boolean | undefined;
  const automatic = vi.fn<typeof automaticDevicePlacement>(async ({ signal }) => {
    const [claim] = readClaimSet(join(workspaceDir(root), 'native-run.lock')).live;
    assert(claim);
    requestNativeRunCancel(root, claim.claimId);
    controller.abort('SIGINT');
    aborted = signal?.aborted;
    throw Object.assign(new Error('no host'), { code: 'STIM_HOSTING_REFUSED' });
  });
  const h = harness({
    context,
    json: true,
    remoteDevice: 'remote-only',
    wait: '90',
    automaticDevicePlacement: automatic,
  });
  const result = await withNativeBuildRun(context, root, { command: 'android', platform: 'android' }, () => h.run(), {
    write: () => {},
  });
  expect(automatic).toHaveBeenCalledWith(
    expect.objectContaining({ placement: 'remote-only', waitMs: 90_000, signal: expect.any(AbortSignal) }),
  );
  expect(aborted).toBe(true);
  expect(result.error?.code).toBe('STIM_CANCELLED');
  expect(h.calls.build).toEqual([]);
});

test('Ctrl-C during the launch readiness wait ends the wait and records a cancelled run', async () => {
  const controller = new AbortController();
  const context = testContext({ signal: controller.signal });
  const h = harness({
    context,
    json: true,
    verifyLaunched: ({ signal }: Parameters<typeof verifyLaunch>[0] = {}) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        controller.abort('SIGINT');
      }),
  });
  const result = await withNativeBuildRun(context, root, { command: 'android', platform: 'android' }, () => h.run(), {
    write: () => {},
  });
  expect(result.error?.code).toBe('STIM_CANCELLED');
  expect(h.stdout.map((line) => JSON.parse(line))).toEqual([expect.objectContaining({ code: 'STIM_CANCELLED' })]);
  expect(readLastBuilds(readWorkspaceState(root)).android).toMatchObject({
    status: 'failed',
    errorCode: 'STIM_CANCELLED',
  });
  expect(readBuildLedger().at(-1)).toMatchObject({ platform: 'android', outcome: 'cancelled' });
});

test('stop cancels Android device preparation waiting for a slot before any build or boot', async () => {
  const boot = vi.fn<() => Promise<void>>(async () => {});
  const controller = new AbortController();
  const context = testContext({ signal: controller.signal });
  const h = harness({
    context,
    json: true,
    ensureDevice: async ({ flags }: Parameters<typeof ensureOwnedDevice>[0]) => {
      const policy = flags!.deviceSlotWait!;
      await withDeviceBootAdmission({ platform: 'android', key: 'stim-new' }, boot, {
        ...policy,
        root,
        max: 1,
        sources: { config: null, sims: [], booting: [{ platform: 'android', key: 'stim-other' }] },
        waitingFor: (info) => {
          policy.waitingFor!(info);
          if (!info) return;
          const [claim] = readClaimSet(join(workspaceDir(root), 'native-run.lock')).live;
          assert(claim);
          requestNativeRunCancel(root, claim.claimId);
          controller.abort('SIGINT');
        },
      });
      return { avdName: 'stim-new', owned: true, created: true };
    },
  });
  const result = await withNativeBuildRun(context, root, { command: 'android', platform: 'android' }, () => h.run(), {
    write: () => {},
  });
  expect(result.error?.code).toBe('STIM_CANCELLED');
  expect(JSON.parse(h.stdout[0]!)).toMatchObject({ code: 'STIM_CANCELLED' });
  expect(boot).not.toHaveBeenCalled();
  expect(h.calls.build).toEqual([]);
  expect(h.calls.install).toEqual([]);
  expect(readClaimSet(join(home, 'device-waits')).live).toEqual([]);
});

describe('registered Android project recipes', () => {
  afterEach(() => resetExecutor());

  function run(h: ReturnType<typeof harness>) {
    return withNativeBuildRun(testContext(), root, { command: 'android', platform: 'android' }, () => h.run(), {
      write: () => {},
    });
  }

  function nativeProject() {
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'tooling-only' }));
    rmSync(join(root, 'android'), { recursive: true });
    mkdirSync(join(root, 'mobile', 'src'), { recursive: true });
    writeFileSync(join(root, 'build.gradle.kts'), 'plugins { id("com.android.application") }');
    writeFileSync(join(root, 'gradlew'), 'fixture wrapper');
    writeFileSync(join(root, 'local.properties'), 'sdk.dir=/fixture-sdk');
    writeFileSync(join(root, 'mobile', 'src', 'Main.kt'), 'class MainActivity');
    return createProjectRegistry([...projectIntegrations, nativeAndroidFixture]);
  }

  function compiler(onCompile: () => void = () => {}) {
    const requests: { file: string; args: readonly string[]; cwd: unknown }[] = [];
    setExecutor(
      makeExecutor({
        runFile(file, args = []) {
          if (file === 'cp') cpSync(args.at(-2)!, args.at(-1)!);
          return '';
        },
        spawn(file, args = [], options = {}) {
          requests.push({ file, args, cwd: options.cwd });
          const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter };
          child.stdout = Object.assign(new EventEmitter(), { setEncoding: () => {} });
          child.stderr = Object.assign(new EventEmitter(), { setEncoding: () => {} });
          setImmediate(() => {
            const dir = join(root, 'products', 'apk', args[0]?.endsWith('Release') ? 'release' : 'debug');
            mkdirSync(dir, { recursive: true });
            writeFileSync(join(dir, 'mobile.apk'), 'native APK');
            writeFileSync(
              join(dir, 'output-metadata.json'),
              JSON.stringify({ elements: [{ outputFile: 'mobile.apk' }] }),
            );
            onCompile();
            child.stdout.emit('data', 'BUILD SUCCESSFUL\n');
            child.emit('exit', 0, null);
            child.emit('close', 0, null);
          });
          return child as unknown as ChildProcess;
        },
      }),
    );
    return requests;
  }

  test.each([
    { variant: 'freeDebug', badSignature: false, hosted: false },
    { variant: 'freeDebug', badSignature: false, hosted: true },
    { variant: 'freeRelease', badSignature: false, hosted: false },
    { variant: 'freeRelease', badSignature: false, hosted: true },
    { variant: 'freeRelease', badSignature: true, hosted: false },
    { variant: 'freeRelease', badSignature: true, hosted: true },
  ])(
    'production native provider verifies signing before install ($variant, hosted: $hosted, bad signature: $badSignature)',
    async ({ variant, badSignature, hosted }) => {
      nativeProject();
      writeFileSync(join(root, 'settings.gradle.kts'), 'include(":mobile")');
      const sdk = join(root, 'native-sdk');
      const tools = join(sdk, 'build-tools', '36.0.0');
      mkdirSync(tools, { recursive: true });
      const signer = join(tools, process.platform === 'win32' ? 'apksigner.bat' : 'apksigner');
      writeFileSync(signer, 'fixture signer');
      const requests: string[][] = [];
      const signatures: string[][] = [];
      setExecutor(
        makeExecutor({
          async runFileAsync(file, args = []) {
            expect(file).toBe(signer);
            signatures.push([...args]);
            if (badSignature) throw new Error('DOES NOT VERIFY');
            return '';
          },
          spawn(file, args = [], options = {}) {
            expect(file).toBe(join(root, process.platform === 'win32' ? 'gradlew.bat' : 'gradlew'));
            expect(options.cwd).toBe(root);
            requests.push([...args]);
            const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stderr: EventEmitter };
            child.stdout = Object.assign(new EventEmitter(), { setEncoding: () => {} });
            child.stderr = Object.assign(new EventEmitter(), { setEncoding: () => {} });
            setImmediate(() => {
              const modelFile = args
                .find((arg) => arg.startsWith('-Pstim.native.model='))!
                .slice('-Pstim.native.model='.length);
              mkdirSync(join(workspaceDir(root), 'gradle-build'), { recursive: true });
              const apk = join(root, 'native.apk');
              writeFileSync(apk, 'signed APK');
              writeFileSync(
                modelFile,
                JSON.stringify({
                  schema: 1,
                  module: ':mobile',
                  variant,
                  applicationId: 'org.example.variant',
                  sdkDirectory: sdk,
                  elements: [{ path: apk, filters: [] }],
                }),
              );
              child.stdout.emit('data', 'BUILD SUCCESSFUL\n');
              child.emit('exit', 0, null);
              child.emit('close', 0, null);
            });
            return child as unknown as ChildProcess;
          },
        }),
      );
      const device = {
        avdName: 'stim-host-native',
        serial: 'emulator-5590',
        consolePort: 5590,
        systemImage: 'system-images;android-36;google_apis;arm64-v8a',
        deviceProfile: 'pixel_6',
        architecture: 'arm64-v8a' as const,
      };
      const placement = {
        machine: 'mini',
        selected: 'mini',
        session: '12345678-1234-1234-1234-123456789abc',
        appAttempt: 'native',
        device,
        agent: { driver: 'none' as const, setting: 'hosting.agentDriver' as const },
      };
      const delivered: unknown[] = [];
      const h = harness({
        variant,
        json: true,
        ...(hosted ? { remoteDevice: 'mini', slot: 'tablet', metroCheck: false } : {}),
        prepareHostedAndroid: async () => {
          return { host: { machine: 'mini', connection: { close() {} } }, choice: device, session: null };
        },
        placeHostedAndroid: async (
          _target: unknown,
          options: {
            mode?: string;
            release: boolean;
            bundle: string;
            bundleId: string;
            devClientScheme?: string;
            reserved: (value: typeof placement) => void;
          },
        ) => {
          expect(readFileSync(options.bundle, 'utf8')).toBe('signed APK');
          expect(options.bundleId).toBe('org.example.variant');
          delivered.push({
            mode: options.mode,
            release: options.release,
            devClientScheme: options.devClientScheme,
          });
          options.reserved(placement);
          return { placement, launched: true };
        },
        resolveSettingsFor: () => ({ optimizations: { android: { compilerCache: 'none' } } }),
      });
      const installed = expect.objectContaining({ packageName: 'org.example.variant' });
      const launched = expect.objectContaining({
        appId: 'org.example.variant',
        runtime: 'process',
        release: variant.endsWith('Release'),
      });
      for (let attempt = 1; attempt <= (badSignature ? 1 : 2); attempt++) {
        const result = await run(h);
        expect(requests).toHaveLength(attempt);
        expect(requests.at(-1)![0]).toBe(':stimExportAndroidApk');
        expect(requests.at(-1)).toContain(`-Pstim.native.variant=${variant}`);
        expect(requests.at(-1)).toContain('--build-cache');
        expect(requests.at(-1)!.some((arg) => /reactNative/.test(arg))).toBe(false);
        expect(signatures.at(-1)).toEqual(['verify', join(root, 'native.apk')]);
        expect(result).toMatchObject(
          badSignature
            ? { ok: false, error: { code: 'STIM_BUILD_FAILED' } }
            : {
                ok: true,
                facts: {
                  bundleId: 'org.example.variant',
                  variant,
                  metroPort: null,
                  launched: true,
                  cacheSkipped: true,
                  cacheKey: null,
                  fingerprint: null,
                },
              },
        );
        expect(result.error?.message?.includes('DOES NOT VERIFY')).toBe(badSignature ? true : undefined);
        expect(h.calls.install).toHaveLength(badSignature || hosted ? 0 : attempt);
        expect(h.calls.launchRelease).toHaveLength(badSignature || hosted ? 0 : attempt);
        expect(h.calls.install.at(-1)).toEqual(badSignature || hosted ? undefined : installed);
        expect(readWorkspaceLaunches(root)).toEqual(
          badSignature ? {} : { [hosted ? 'android:tablet' : 'android']: launched },
        );
        expect(result.facts?.host?.machine).toBe(hosted && !badSignature ? 'mini' : undefined);
        expect(h.calls.ensureDevice).toHaveLength(hosted ? 0 : attempt);
        expect(h.calls.booted).toHaveLength(hosted ? 0 : attempt);
        expect(delivered).toEqual(
          hosted && !badSignature
            ? Array.from({ length: attempt }, () => ({
                mode: 'process',
                release: variant.endsWith('Release'),
                devClientScheme: undefined,
              }))
            : [],
        );
      }
      for (const calls of [
        h.calls.metro,
        h.calls.fingerprint,
        h.calls.prebuild,
        h.calls.build,
        h.calls.swapApk,
        h.calls.loadProvider,
        h.calls.launch,
        h.calls.verify,
      ])
        expect(calls).toEqual([]);
    },
  );

  test.each(['debug', 'release'])(
    'a native %s recipe reuses its APK with release bundle swaps disabled',
    async (variant) => {
      const registry = nativeProject();
      const requests = compiler();
      const h = harness({
        projectRegistry: registry,
        variant,
        json: true,
        resolveSettingsFor: () => ({ optimizations: { releaseBundleSwap: false } }),
      });
      const first = await run(h);
      expect(first.ok).toBe(true);
      expect(first.facts).toMatchObject({
        variant,
        metroPort: null,
        bundleId: 'org.example.native',
        launched: true,
        cacheHit: false,
      });
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({ file: join(root, 'gradlew'), cwd: root });
      expect(requests[0]!.args[0]).toBe(variant === 'release' ? ':mobile:assembleRelease' : ':mobile:assembleDebug');
      expect(requests[0]!.args.some((arg) => arg.includes('reactNativeArchitectures'))).toBe(false);
      expect(h.calls.install[0]).toMatchObject({
        serial: 'emulator-5584',
        packageName: 'org.example.native',
        allowUninstall: variant === 'release',
      });
      expect(h.calls.launchRelease).toEqual([
        { serial: 'emulator-5584', packageName: 'org.example.native', launchExtras: {} },
      ]);
      expect(h.calls.verifyRelease).toEqual([
        { serial: 'emulator-5584', packageName: 'org.example.native', signal: expect.any(AbortSignal) },
      ]);
      for (const calls of [
        h.calls.metro,
        h.calls.fingerprint,
        h.calls.prebuild,
        h.calls.build,
        h.calls.swapApk,
        h.calls.loadProvider,
        h.calls.launch,
      ])
        expect(calls).toEqual([]);
      const launch = readWorkspaceLaunches(root).android;
      expect(launch).toMatchObject({
        appId: 'org.example.native',
        metroPort: null,
        release: variant === 'release',
        runtime: 'process',
      });
      const second = await run(h);
      expect(second.facts).toMatchObject({
        variant,
        metroPort: null,
        cacheHit: 'local',
        cacheSkipped: false,
        launched: true,
      });
      expect(requests).toHaveLength(1);
      expect(readFileSync(second.facts!.appPath!, 'utf8')).toBe('native APK');
      const reload = await runReload({
        root,
        platform: 'android',
        deps: {
          findWorkspace: () => root,
          getProject: () => getProject(root),
          resolveAndroid: async () => ({ serial: 'emulator-5584' }),
          androidProcess: async () => ({ state: 'running', pid: 4242 }),
          readBrowser: () => null,
          resolveMetro: never('a native reload Metro probe'),
          reloadMetro: never('a native reload Metro command'),
          ensureReverse: never('a native reload reverse'),
        },
      });
      expect(reload).toMatchObject({ ok: false, error: { code: 'STIM_NO_METRO' } });
      assert(!reload.ok);
      expect(reload.error.message).toContain('native process without Metro');
      const log = readFileSync(join(workspaceLogsDir(root), 'build-android.ndjson'), 'utf8');
      expect(log).toContain('native process');
      expect(log).not.toContain('fetched a bundle');
      expect(log).not.toContain('embedded JS');
    },
  );

  test('a cache-ineligible native recipe compiles every run without cache access or shared-build waits', async () => {
    nativeProject();
    const cache = vi.fn<() => never>(never('cache access without an identity'));
    const loadProvider = vi.fn<() => never>(never('provider access without an identity'));
    const projectRegistry = createProjectRegistry([
      ...projectIntegrations,
      {
        ...nativeAndroidFixture,
        inspect(path) {
          const match = nativeAndroidFixture.inspect(path);
          return match
            ? {
                ...match,
                android: async (resolved) => {
                  const project = await match.android!(resolved);
                  return {
                    ...project,
                    artifact(context) {
                      return {
                        ...project.artifact(context),
                        identity: async () => ({
                          cacheIneligible: 'native inputs include an undeclared external file',
                        }),
                        reconcile: async () => ({ identity: null, rekeyedBy: [], cacheRefusal: null }),
                        cache,
                        expoCache: { load: loadProvider, runOptions: null },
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
    const acquireSlot = vi.fn<typeof acquireBuildSlot>(async () => {
      expect(slotHeld).toBe(false);
      slotHeld = true;
      return { acquired: true, path: '/slot', index: 0 };
    });
    const releaseSlot = vi.fn<() => boolean>(() => {
      expect(slotHeld).toBe(true);
      slotHeld = false;
      return true;
    });
    const h = harness({
      projectRegistry,
      json: true,
      getLimits: () => ({ maxBuilds: 1, maxDevices: 0 }),
      acquireSlot,
      releaseSlot,
      resolveCacheProvider: () => ({ provider: 'fixture', options: {} }),
      loadCacheProviderModule: loadProvider,
    });
    for (let attempt = 1; attempt <= 2; attempt++) {
      const result = await run(h);
      expect(result.ok).toBe(true);
      expect(result.facts).toMatchObject({
        fingerprint: null,
        cacheKey: null,
        cacheHit: false,
        cacheSkipped: true,
        waitedForBuild: null,
        launched: true,
      });
      expect(requests).toHaveLength(attempt);
      expect(acquireSlot).toHaveBeenCalledTimes(attempt);
      expect(releaseSlot).toHaveBeenCalledTimes(attempt);
      expect(slotHeld).toBe(false);
      expect(readClaimSet(join(workspaceDir(root), 'native-run.lock')).live).toEqual([]);
    }
    expect(cache).not.toHaveBeenCalled();
    expect(loadProvider).not.toHaveBeenCalled();
    expect(h.calls.acquireLock).toEqual([]);
    expect(h.calls.waitForBuild).toEqual([]);
    expect(h.calls.releaseLock).toEqual([]);
    expect(h.calls.install).toHaveLength(2);
  });

  test('a native source edit during compilation prevents publication and the next run recompiles', async () => {
    const registry = nativeProject();
    let edited = false;
    const requests = compiler(() => {
      if (!edited) writeFileSync(join(root, 'mobile', 'src', 'Main.kt'), 'class ChangedActivity');
      edited = true;
    });
    const h = harness({ projectRegistry: registry, variant: 'debug' });
    const first = await run(h);
    expect(first.ok).toBe(true);
    expect(first.facts).toMatchObject({ cacheKey: null, fingerprint: null, launched: true });
    expect(resolveBuild('android', h.calls.acquireLock[0]!.key!)).toBeNull();
    const second = await run(h);
    expect(second.ok).toBe(true);
    expect(requests).toHaveLength(2);
    expect(resolveBuild('android', second.facts!.cacheKey!)).not.toBeNull();
    const third = await run(h);
    expect(third.facts?.cacheHit).toBe('local');
    expect(requests).toHaveLength(2);
  });

  test.each([{ device: true }, { easProfile: 'development' }])(
    'unsupported recipe capabilities refuse before resources: %j',
    async (options) => {
      const registry = nativeProject();
      const h = harness({ ...options, projectRegistry: registry });
      const result = await run(h);
      expect(result.error?.code).toBe('STIM_BAD_ARG');
      expect(result.error?.message).toContain('This project integration does not support');
      expect(h.calls.ensureDevice).toEqual([]);
      expect(h.calls.fingerprint).toEqual([]);
      expect(h.calls.metro).toEqual([]);
      expect(h.calls.build).toEqual([]);
    },
  );

  test('two admitted Android recipes refuse before source or device work', async () => {
    const registry = nativeProject();
    writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { 'react-native': '0.81.0' } }));
    const h = harness({ projectRegistry: registry });
    const result = await run(h);
    expect(result.error?.code).toBe('STIM_NO_PROJECT');
    expect(result.error?.message).toContain('react-native, test-native-android');
    expect(h.calls.ensureStorage).toEqual([]);
    expect(h.calls.ensureDevice).toEqual([]);
    expect(h.calls.fingerprint).toEqual([]);
  });
});

test('interrupting EAS lookup reports one Android JSON cancellation before building or installing', async () => {
  const controller = new AbortController();
  const context = testContext({ signal: controller.signal });
  const h = harness({
    context,
    json: true,
    easProfile: 'development',
    detectIsExpo: () => true,
    resolveEasDevelopmentBuild: async () => {
      controller.abort('SIGINT');
      throw Object.assign(new Error('EAS lookup was cancelled.'), { code: 'STIM_CANCELLED' });
    },
  });
  const result = await withNativeBuildRun(context, root, { command: 'android', platform: 'android' }, () => h.run(), {
    write: () => {},
  });
  expect(result.error?.code).toBe('STIM_CANCELLED');
  expect(h.stdout).toHaveLength(1);
  const output = h.stdout[0];
  assert(output);
  expect(JSON.parse(output)).toMatchObject({ code: 'STIM_CANCELLED' });
  expect(h.calls.build).toEqual([]);
  expect(h.calls.install).toEqual([]);
});

test.each(['local build', 'EAS hit'])(
  'cancellation during %s cache storage refuses Android installation and releases the native claim',
  async (source) => {
    const controller = new AbortController();
    const context = testContext({ signal: controller.signal });
    const h = harness({
      context,
      json: true,
      ...(source === 'EAS hit'
        ? {
            loadProvider: async () => ({ provider: { easCli: '/fixture/eas' }, name: 'eas' }),
            resolveRemoteBuild: async () => ({ appPath: '/downloads/fixture.apk' }),
          }
        : {}),
      storeCached: async () => {
        controller.abort('SIGINT');
        throw new Error('copy stopped');
      },
    });
    const result = await withNativeBuildRun(context, root, { command: 'android', platform: 'android' }, () => h.run(), {
      write: () => {},
    });
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('STIM_CANCELLED');
    expect(h.stdout).toHaveLength(1);
    const output = h.stdout[0];
    assert(output);
    expect(JSON.parse(output)).toMatchObject({ code: 'STIM_CANCELLED' });
    expect(h.calls.install).toEqual([]);
    expect(readClaimSet(join(workspaceDir(root), 'native-run.lock')).live).toEqual([]);
  },
);

test.each([false, true])(
  'provider upload cancellation after launch emits one Android refusal and records failure (hosted: %s)',
  async (hosted) => {
    const context = testContext();
    let uploadAborted = false;
    const cancel = () => {
      const [claim] = readClaimSet(join(workspaceDir(root), 'native-run.lock')).live;
      assert(claim);
      requestNativeRunCancel(root, claim.claimId);
    };
    const device = {
      avdName: 'stim-host-private',
      serial: 'emulator-5554',
      consolePort: 5554,
      deviceProfile: 'pixel_7',
      systemImage: 'system-images;android-30;google_apis;x86_64',
      architecture: 'x86_64' as const,
    };
    const h = harness({
      context,
      ...(hosted
        ? {
            remoteDevice: 'mini',
            prepareHostedAndroid: async () => ({ host: { machine: 'mini' }, choice: device, session: null }),
            placeHostedAndroid: async () => {
              cancel();
              return {
                placement: {
                  machine: 'mini',
                  selected: 'mini',
                  session: '12345678-1234-1234-1234-123456789abc',
                  appAttempt: 'app',
                  device,
                  agent: { driver: 'none' as const, setting: 'hosting.agentDriver' as const },
                },
                launched: true,
              };
            },
          }
        : {}),
      json: true,
      resolveCacheProvider: () => ({ provider: './cache.cjs', options: {}, baseDir: root }),
      loadCacheProviderModule: async () => ({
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
                    reject(signal.reason);
                  },
                  { once: true },
                );
              }),
          },
        },
      }),
      launch: async () => {
        cancel();
        return {};
      },
    });
    const result = await withNativeBuildRun(context, root, { command: 'android', platform: 'android' }, () => h.run(), {
      write: () => {},
    });
    expect(uploadAborted).toBe(true);
    expect(result.error?.code).toBe('STIM_CANCELLED');
    expect(h.stdout).toHaveLength(1);
    const output = h.stdout[0];
    assert(output);
    expect(JSON.parse(output)).toMatchObject({ code: 'STIM_CANCELLED' });
    expect(readLastBuilds(readWorkspaceState(root)).android).toMatchObject({
      status: 'failed',
      errorCode: 'STIM_CANCELLED',
    });
  },
);

test('cache.fingerprintEnv strips disallowed project env vars from Android prebuild and gradle', async () => {
  writeFileSync(join(root, '.stim.json'), JSON.stringify({ cache: { fingerprintEnv: [] } }));
  vi.stubEnv('APP_VARIANT', 'paid');
  try {
    let prebuildOpts: { env?: NodeJS.ProcessEnv } | undefined;
    let buildOpts: { env?: NodeJS.ProcessEnv } | undefined;
    const h = harness({
      planPrebuildFor: () => 'generate',
      prebuild: async (_root: string, _platform: string, _log: unknown, opts?: { env?: NodeJS.ProcessEnv }) => {
        prebuildOpts = opts;
        return { ok: true, durationMs: 100 };
      },
      build: async (_args: BuildArgs = {}, opts?: { env?: NodeJS.ProcessEnv }) => {
        buildOpts = opts;
        return makeAndroidBuildSuccess({ apkPath: fakeApk(), durationMs: 100, lastLines: [] });
      },
    });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(prebuildOpts?.env).toBeDefined();
    expect(prebuildOpts?.env?.APP_VARIANT).toBeUndefined();
    expect(buildOpts?.env).toBeDefined();
    expect(buildOpts?.env?.APP_VARIANT).toBeUndefined();
  } finally {
    vi.unstubAllEnvs();
  }
});

test('cache.ignoreEnv strips ignored env vars from Release cache-hit APK swaps', async () => {
  writeFileSync(join(root, '.stim.json'), JSON.stringify({ cache: { ignoreEnv: ['EXPO_PUBLIC_*'] } }));
  vi.stubEnv('EXPO_PUBLIC_FLAG', 'secret');
  try {
    const cached = join(root, 'cached.apk');
    const h = harness({
      variant: 'productionRelease',
      resolveCached: () => cached,
    });
    const result = await h.run();
    expect(result.ok).toBe(true);
    expect(h.calls.swapApk[0]?.env).toBeDefined();
    expect(h.calls.swapApk[0]?.env?.EXPO_PUBLIC_FLAG).toBeUndefined();
  } finally {
    vi.unstubAllEnvs();
  }
});
