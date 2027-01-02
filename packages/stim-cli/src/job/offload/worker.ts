import { withSccache } from '../../engine/sccache.ts';
import {
  CLONE_MIN_BYTES,
  cloneCopy,
  dependencyInstall,
  reusableDependencies,
  type StimContext,
  withAmbientContext,
} from '@stim-cli/core';
import { ClaimRefusedError, ClaimUnavailableError } from '@stim-cli/core/ownership-claim';
import { processContext } from '../../cli-operation.ts';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  reactNativeArtifactReceipt,
  reactNativeArtifactToolchain,
  reactNativeBuildQuery,
  reusedReactNativeArtifact,
} from '../../offload/react-native-artifact.ts';
import { apkPackage, dumpApkManifest, isReleaseVariant } from '../../commands/android/support.ts';
import {
  chmodSync,
  constants,
  copyFileSync,
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { loadavg } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve as resolvePath, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';

import { buildIos, buildAndroid, gradlewPath } from '../../integrations/react-native-build.ts';
import { buildLinuxApp } from '../../linux/build.ts';
import { resolveLinuxAppPlan, resolveLinuxConfiguration } from '../../integrations/linux-project.ts';
import { runWindowsBuildStep } from '../../windows/build-step.ts';
import {
  resolveWindowsAppPlan,
  resolveWindowsConfiguration,
  stageWindowsApp,
} from '../../integrations/windows-project.ts';
import { resolveMacosConfiguration } from '../../integrations/macos-project.ts';
import { compileSwiftpm } from '../../integrations/swiftpm-compilation-cache.ts';
import { rustCommandFor } from '../../engine/test-kinds.ts';
import { spawnDeclared } from '../../engine/spawn-claims.ts';
import { clearCorruptCompilationCache, COMPILATION_CACHE_CORRUPT } from '../../cache/compilation-cache-corruption.ts';
import {
  podsAreStale,
  podsAutolinkingChanged,
  readPodState,
  recordPodsAutolinking,
  runPodInstall,
} from '../../engine/deps.ts';
import { planPrebuild, prebuildPlanRefusal, recordPrebuild, runPrebuild } from '../../engine/prebuild.ts';
import type { CcacheActivity, CompilationCacheActivity } from '../../engine/build-facts.ts';
import { CCACHE_UNAVAILABLE, resolveCcache } from '../../engine/ccache.ts';
import { assembleTaskFor } from '../../engine/gradle.ts';

import { getExecutor, observeDetachedChildren, windowsSystemExecutable } from '../../exec.ts';
import { processGroupAlive } from '../../ownership-claim.ts';
import { groupExitBudgetMs } from '../../process-group-exit.ts';
import { captureProcessIdentity, inspectProcessIdentity } from '../../process-identity.ts';
import {
  fingerprint as computeFingerprint,
  fingerprintRuntime,
  useParentFingerprintOwnership,
  type Fingerprint,
} from '../../fingerprint/evaluate.ts';
import { jobEnv, materializeFingerprintEnv } from '../../fingerprint/env.ts';
import { installRoot, targetLayout } from '../../fingerprint/inputs.ts';
import { diffInputs, isUncertain, type Input } from '../../fingerprint/key.ts';
import { resolveReplayEnvPath } from '../../fingerprint/replay.ts';
import { git, gitQuiet } from '../../workspace/git.ts';
import { stripAnsi } from '../../process-output.ts';
import { resolveBundleExtras, stageBundle } from '../../macos/stage.ts';
import { manifestDigest } from '../../offload/manifest.ts';
import { pathNodeVersion, projectNodeLine, unmetNodePin, withProjectNode } from '../../stimd/metro/project-node.ts';
import {
  configuredWorkers,
  packageScripts,
  allowsBuildSccache,
  allowsTestSccache,
  cargoBuildJobs,
  planTestRun,
  testWorkerCount,
  vitestVersionFor,
  type PackageManager,
} from '../../engine/test-run.ts';
import { releaseBuildSlot, tryAcquireBuildSlot } from '../../engine/build-slots.ts';
import { slotRunMarker } from '../../engine/slot-queue.ts';
import { logLines, parseNdjsonText, type NdjsonWriter } from '../../ndjson.ts';
import type { Optimizations } from '../../optimizations.ts';
import { isReleaseConfiguration, podAction } from '../../commands/ios/support.ts';
import type { AndroidBuildOptions } from '../../offload/client.ts';
import { workerToolchain } from '../../offload/toolchain.ts';
import { availableIphone, useJdkMajor } from '../../engine/toolchain.ts';
import { verifyNativeTransfer } from '../../offload/native-source.ts';
import { selectNativeXcodeProject } from '../../integrations/native-xcode-project.ts';
import { nativeXcodeMetadataDirectories } from '../../integrations/native-xcode-inputs.ts';
import type {
  BuildAndroidOptions,
  BuildFingerprintSource,
  BuildStartParams,
  BuildSwiftpmArtifactQuery,
  GradleOffloadInputs,
} from '@stim-cli/core/protocol';
import {
  swiftpmWorkerArtifactSnapshot,
  swiftpmArtifactFromReceipt,
  readSwiftpmWorkerToolchain,
} from '../../offload/swiftpm-artifact.ts';
import type { SwiftpmArtifactReceipt } from '../../offload/swiftpm-artifact.ts';
import { isJsonObject, windowsShortDir, windowsShortDirKey } from '@stim-cli/core/state';
import { projectRegistry } from '../../integrations/projects.ts';
import { withIosOperationScope } from '../../integrations/ios-operation-scope.ts';
import { unresolvedCleanup } from '../../engine/acquire-artifact.ts';
import { loadJobPluginIos, workerJobPlugin } from '../../integrations/plugin-module.ts';
import { runPluginIosBuild, type IosPluginSource } from '../../integrations/plugin-ios.ts';
import { forgetCreatedDeviceAsync, readCreatedDevices } from '../../devices/created-devices.ts';
import { findStaleLedgerEntries } from '../../commands/gc/ledger.ts';
import {
  bootIosSim,
  createOwnedIosSim,
  listAllIosSimsAsync,
  listIosRuntimesAsync,
  pickDefaultIosCreation,
  type IosCreationChoice,
  type IosRuntime,
  type IosSimRecord,
} from '../../devices/ios.ts';
import { deleteOwnedIosSimNow, teardownOwnedIosSim, teardownUnavailableOwnedIosSim } from '../../devices/teardown.ts';
import { withDeviceBootAdmission } from '../../engine/device-capacity.ts';
import type { IosProject } from '../../integrations/ios-project.ts';
import { buildIosOperation } from '../../commands/ios/build.ts';
import { buildAndroidOperation } from '../../commands/android/build.ts';
import {
  gradleOffloadInputs,
  gradleStateDirectories,
  nativeGradleOutputs,
  validateGradleManifest,
  verifyGradleTransfer,
} from '../../integrations/native-gradle-inputs.ts';
import { writeConfigSetting } from '../../workspace/config.ts';
import {
  nativeGradleArtifactSnapshotFromReceipt,
  nativeGradleWorkerArtifactIdentity,
  nativeGradleWorkerScope,
  type NativeGradleArtifactReceipt,
} from '../../integrations/native-gradle-artifact-inputs.ts';
import { workspaceGradleBuild, workspaceLogsDir } from '../../workspace/paths.ts';
import {
  androidLayoutSetting,
  iosProjectDirSetting,
  type AndroidLayout,
  type IosProjectDir,
} from '../../workspace/settings.ts';

/** One entry of the source transfer: a visible file of the checkout, or a native build's file or directory input. */
interface ManifestEntry {
  path: string;
  kind: 'file' | 'exec' | 'link' | 'directory';
  size: number;
  sha256: string;
}

/** What stim-server hands this process on stdin; it has already checked every path and blob. */
interface WorkerJob extends Pick<
  BuildStartParams,
  | 'fingerprintSchema'
  | 'fingerprintEnv'
  | 'fingerprintNative'
  | 'fingerprintLayout'
  | 'fingerprintRuntime'
  | 'fingerprintInputs'
  | 'fingerprintPodspecs'
> {
  job: string;
  area: string;
  fingerprintTemp: string;
  blobs: string;
  manifest: ManifestEntry[];
  platform: 'ios' | 'android' | 'macos' | 'windows' | 'linux';
  windows?: Extract<BuildStartParams, { platform: 'windows' }>['windows'];
  linux?: Extract<BuildStartParams, { platform: 'linux' }>['linux'];
  macos: {
    product: string;
    infoPlist: string;
    bundleId: string;
    resources?: Record<string, string>;
    assetCatalog?: string | null;
    artifactInputs?: BuildSwiftpmArtifactQuery['inputs'];
  } | null;
  swiftpmCache: string;
  sccacheDir?: string;
  project: string;
  isExpo: boolean;
  configuration: string | null;
  scheme: string | null;
  iosProjectPath?: string | null;
  runtime: string | null;
  android: AndroidBuildOptions | null;
  expectedFingerprint: string | null;
  /** The client's sources of `expectedFingerprint`, when its stim-server forwards them. */
  expectedSources?: BuildFingerprintSource[];
  cacheArtifact?: boolean;
  /** The client has no Xcode and left pod install to this machine, which may then rekey sources in the iOS project. */
  podsOnWorker?: boolean;
  /** The client's cache reads allow the app stim-server retained under the fingerprint after this machine's pod install. */
  reuseArtifact?: boolean;
  /** The directory of stim-server's retained artifacts for this client's repository. */
  artifactCache?: string;
  stimBuild?: string;
  compat?: number;
  /** The JDK major the client builds on; the build runs on an installed JDK of it when the default differs. */
  jdk?: string;
  native?: BuildStartParams['native'];
  plugin?: BuildStartParams['plugin'];
  /** The install folder of `plugin` the job host found among its machine's installs, for a plugin added with `stim plugin add`. */
  pluginInstall?: string;
  optimizations: Optimizations['ios'] | null;
}

interface WorkerTimings {
  syncMs: number;
  depsMs: number;
  prebuildMs: number;
  podsMs: number;
  fingerprintMs: number;
  buildMs: number;
  packageMs: number;
}

type WorkerResult =
  | {
      ok: true;
      artifact: { path: string; name: string; size: number; sha256: string; prefixMapped?: boolean };
      fingerprint: string | null;
      reused?: true;
      androidPackage?: string;
      sourceDigest?: string;
      cacheArtifact?: { identity: { hash: string; key: string }; receipt: NativeGradleArtifactReceipt };
      reactNativeArtifact?: NonNullable<ReturnType<typeof reactNativeArtifactReceipt>>;
      swiftpmArtifact?: Awaited<ReturnType<typeof swiftpmWorkerArtifactSnapshot>>;
      compilationCache: CompilationCacheActivity | CcacheActivity | Record<string, never>;
      timings: WorkerTimings;
    }
  | { ok: false; code: string; message: string; timings: WorkerTimings };

function emit(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

let cancelled = new AbortController();
const cancelCleanups = new Set<() => void>();
const creations = new Set<Promise<unknown>>();
let resultWritten = false;

function emitResult(value: Record<string, unknown>): void {
  if (resultWritten || cancelled.signal.aborted) return;
  resultWritten = true;
  emit({ type: 'result', ...value });
}

function cancelOnSigterm(): () => void {
  const detached = new Map<string, { pid: number; processToken: string } | null>();
  observeDetachedChildren({
    begin() {
      cancelled.signal.throwIfAborted();
      const token = randomUUID();
      detached.set(token, null);
      return token;
    },
    started(token, pid) {
      const captured = captureProcessIdentity(pid);
      if (captured.ok) detached.set(token, { pid, processToken: captured.token });
    },
    settled(token) {
      detached.delete(token);
    },
  });
  const onSigterm = () => {
    cancelled.abort(new Error('The build was cancelled.'));
    for (const cleanup of cancelCleanups) {
      try {
        cleanup();
      } catch {}
    }
    const finish = async () => {
      await Promise.allSettled(creations);
      const line = resultWritten
        ? ''
        : `${JSON.stringify({ type: 'result', ok: false, code: 'cancelled', message: 'The build was cancelled.', fingerprintSettled: true })}\n`;
      resultWritten = true;
      process.stdout.write(line, () => process.exit(143));
    };
    // @ref LLP 0009#repository-ownership-and-cleanup -- a cancelled worker reports settled only once its detached groups are gone
    const poll = () => {
      for (const [token, record] of detached)
        if (record && inspectProcessIdentity(record) === 'gone' && !processGroupAlive(record.pid))
          detached.delete(token);
      if (detached.size === 0) void finish();
      else setTimeout(poll, 25);
    };
    poll();
  };
  process.once('SIGTERM', onSigterm);
  return () => {
    process.off('SIGTERM', onSigterm);
    observeDetachedChildren(null);
  };
}

function note(phase: string, msg: string): void {
  emit({ type: 'phase', phase, msg });
}

function relayWriter(file: string): NdjsonWriter {
  let written = 0;
  return {
    file,
    write(record) {
      written += 1;
      emit({ type: 'log', record });
      return true;
    },
    close: () => ({ file, written, dropped: 0, lastError: null }),
    get written() {
      return written;
    },
    dropped: 0,
    lastError: null,
  };
}

function blobPath(blobs: string, sha256: string): string {
  return join(blobs, sha256.slice(0, 2), sha256);
}

/** Whether every directory above `path` inside `root` is a real directory, so removing it cannot leave `root`. */
function realParents(root: string, path: string): boolean {
  let current = root;
  for (const part of path.split('/').slice(0, -1)) {
    current = join(current, part);
    try {
      if (!lstatSync(current).isDirectory()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/** Makes every directory above `path` inside `root` a real directory, replacing a file or symlink in the way. */
function ensureParents(root: string, path: string): void {
  let current = root;
  for (const part of path.split('/').slice(0, -1)) {
    current = join(current, part);
    let stat;
    try {
      stat = lstatSync(current);
    } catch {
      mkdirSync(current);
      continue;
    }
    if (stat.isDirectory()) continue;
    rmSync(current, { force: true });
    mkdirSync(current);
  }
}

const PRIVATE_DIRS = [
  "$ErrorActionPreference = 'Stop'",
  '$me = [Security.Principal.WindowsIdentity]::GetCurrent().User',
  '$acl = New-Object Security.AccessControl.DirectorySecurity',
  '$acl.SetAccessRuleProtection($true, $false)',
  "foreach ($sid in @($me, (New-Object Security.Principal.SecurityIdentifier 'S-1-5-18'))) {",
  "  $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')))",
  '}',
  'foreach ($line in [Console]::In.ReadToEnd().Split([char]10) | ForEach-Object { $_.Trim() } | Where-Object { $_ }) {',
  '  $dir, $key = $line.Split([char]9)',
  '  [void][IO.Directory]::CreateDirectory($dir, $acl)',
  '  $current = Get-Acl -LiteralPath $dir',
  '  $owner = $current.GetOwner([Security.Principal.SecurityIdentifier]).Value',
  "  if ($owner -notin @($me.Value, 'S-1-5-32-544', 'S-1-5-18')) { [Console]::Error.WriteLine(\"$dir is owned by $owner\"); exit 3 }",
  "  $foreign = $current.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | Where-Object { $_.IdentityReference.Value -notin @($me.Value, 'S-1-5-18') }",
  '  if (-not $current.AreAccessRulesProtected -or $foreign) { Set-Acl -LiteralPath $dir -AclObject $acl }',
  '  if ($key) {',
  '    $marker = "$dir.owner"',
  '    if (-not (Test-Path -LiteralPath $marker)) { Set-Content -NoNewline -LiteralPath $marker -Value $key }',
  '    elseif ((Get-Content -Raw -LiteralPath $marker) -ne $key) { [Console]::Error.WriteLine("$dir belongs to another build area"); exit 4 }',
  '  }',
  '}',
].join('\n');

/**
 * Creates each directory, in order, with access for this user and SYSTEM only, and gives an existing one that ACL.
 * A directory at the drive root inherits the root's ACL, which lets every authenticated user modify it, so another
 * account could plant code in a build; one that another account owns could hold such code, so it is refused. A
 * directory with a key records it in `<dir>.owner` and is refused when another key is recorded there, since the
 * short names of different areas can collide.
 */
function makePrivateWindowsDirs(dirs: Array<[dir: string, key?: string]>): void {
  try {
    getExecutor().runFile(
      windowsSystemExecutable('powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', PRIVATE_DIRS],
      {
        input: dirs.map((entry) => entry.join('\t')).join('\n'),
        // Windows PowerShell must rebuild pwsh's module path: https://github.com/PowerShell/PowerShell/issues/18530.
        omitEnv: Object.keys(process.env).filter((key) => key.toLowerCase() === 'psmodulepath'),
        timeoutMs: 60_000,
      },
    );
  } catch (error) {
    const reason = (error instanceof Error ? error.message : String(error)).trim().split('\n').at(-1);
    throw new Error(`Could not prepare the private Windows build directories: ${reason}`, { cause: error });
  }
}

/**
 * Creates the checkout directory `src` of `area`. On Windows it is a junction to a private `windowsShortDir`, and the
 * repository's Gradle home is made private too; an area whose `src` is a directory keeps it.
 */
function ensureCheckout(area: string, src: string, job: Pick<WorkerJob, 'plugin' | 'project'>): void {
  if (job.plugin && job.project === '') pluginCheckout(area, job.plugin.checkout.name, job.plugin.checkout.sibling);
  const stat = lstatSync(src, { throwIfNoEntry: false });
  if (process.platform === 'win32') {
    const linked = !stat || stat.isSymbolicLink();
    const realArea = realpathSync(area);
    const target = windowsShortDir(realArea);
    const gradleHome = process.env.GRADLE_USER_HOME;
    const dirs: Array<[dir: string, key?: string]> = [[dirname(target)]];
    if (linked) dirs.push([target, windowsShortDirKey('checkout', realArea)]);
    if (gradleHome) dirs.push([gradleHome, windowsShortDirKey('gradle', area)]);
    makePrivateWindowsDirs(dirs);
    if (!linked) return;
    let current: string | null = null;
    try {
      current = realpathSync(src);
    } catch {}
    if (current?.toLowerCase() === target.toLowerCase()) return;
    if (stat) rmSync(src, { force: true });
    symlinkSync(target, src, 'junction');
    return;
  }
  mkdirSync(src, { recursive: true });
}

interface MirrorRecord {
  [path: string]: { sha256: string; kind: ManifestEntry['kind']; mtimeMs: number; size: number };
}

const REPOSITORY_GIT_ENV = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_GRAFT_FILE',
  'GIT_SHALLOW_FILE',
  'GIT_NAMESPACE',
  'GIT_QUARANTINE_PATH',
  'GIT_CONFIG',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_PARAMETERS',
]);

function mirrorGit(src: string) {
  const config = ['-c', 'core.hooksPath=/dev/null', '-c', 'maintenance.auto=false', '-c', 'gc.auto=0'];
  const gitDir = join(src, '.git');
  const omitEnv = Object.keys(process.env).filter((name) => REPOSITORY_GIT_ENV.has(name.toUpperCase()));
  const env = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  return {
    run(args: readonly string[], options: Parameters<typeof git>[2] = {}) {
      return git(src, [...config, ...args], { ...options, omitEnv, env: { ...env, ...options.env } });
    },
    hasGitDir: () =>
      gitQuiet(src, ['--git-dir', gitDir, 'rev-parse', '--resolve-git-dir', gitDir], { omitEnv, env }) !== null,
    head: () => gitQuiet(src, ['rev-parse', '--verify', 'HEAD'], { omitEnv, env }),
  };
}

function initializeMirror(src: string, { run, hasGitDir, head }: ReturnType<typeof mirrorGit>): void {
  const gitDir = join(src, '.git');
  const metadata = lstatSync(gitDir, { throwIfNoEntry: false });
  if (metadata && !metadata.isDirectory()) throw new Error(`${gitDir} is not a real directory.`);
  const common = join(gitDir, 'commondir');
  if (lstatSync(common, { throwIfNoEntry: false })) throw new Error(`${common} can redirect the Git mirror.`);
  const options = { write: true, timeoutMs: 30_000 };
  if (!metadata || !hasGitDir()) {
    const uid = process.getuid?.();
    if (uid !== undefined && (lstatSync(src).uid !== uid || (metadata && metadata.uid !== uid)))
      throw new Error(`${src} or its Git directory is owned by another user.`);
    run(['init', '--quiet', '--template='], options);
  }
  const top = run(['rev-parse', '--show-toplevel']);
  if (realpathSync(top) !== src) throw new Error(`Git resolved ${top} instead of the mirror at ${src}.`);
  const needsInitialCommit = head() === null;
  if (needsInitialCommit) run(['config', '--local', 'core.excludesFile', '/dev/null'], options);
  run(['read-tree', '--empty'], options);
  if (needsInitialCommit) {
    // React Native development podspecs resolve HEAD even for local path pods.
    run(['commit', '--quiet', '--allow-empty', '--no-gpg-sign', '-m', 'Initialize build mirror'], {
      ...options,
      env: {
        GIT_AUTHOR_NAME: 'Stim',
        GIT_AUTHOR_EMAIL: 'build@stim.invalid',
        GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z',
        GIT_COMMITTER_NAME: 'Stim',
        GIT_COMMITTER_EMAIL: 'build@stim.invalid',
        GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z',
      },
    });
  }
}

function cloneJobCopy(from: string, to: string): Promise<void> {
  return cloneCopy(from, to, {
    runFile: (file, args) =>
      getExecutor().runFileAsync(file, args, { timeoutMs: 'unbounded', signal: cancelled.signal }),
    signal: cancelled.signal,
  });
}

/** The fields of a job that preparing its mirror reads: a build's, or a test run's with no native inputs. */
type MirrorJob = Pick<WorkerJob, 'area' | 'blobs' | 'manifest' | 'native' | 'plugin' | 'project'>;

async function materialize(
  job: MirrorJob,
  src: string,
  runGit: ReturnType<typeof mirrorGit>['run'],
  test: boolean,
): Promise<{ written: number; removed: number; record: MirrorRecord }> {
  const recordFile = join(job.area, 'mirror.json');
  const dirty = join(job.area, 'tested');
  const verify = existsSync(dirty);
  let previous: MirrorRecord = {};
  try {
    previous = JSON.parse(readFileSync(recordFile, 'utf8')) as MirrorRecord;
  } catch {}
  let retained: string[] = [];
  if (job.native) {
    if (job.native.provider === 'gradle') {
      const declaration = gradleOffloadInputs(job.native.inputs);
      validateGradleManifest(job.project, declaration, job.manifest);
      let receipt: { project?: unknown; directories?: unknown } = {};
      try {
        receipt = JSON.parse(readFileSync(join(job.area, 'gradle-outputs.json'), 'utf8'));
      } catch {}
      const allowed = [...declaration.outputs, ...gradleStateDirectories(job.project)];
      if (receipt.project === job.project && Array.isArray(receipt.directories))
        retained = allowed.filter((path) => (receipt.directories as unknown[]).includes(path));
      retained = await nativeGradleOutputs(
        src,
        { complete: true, ignored: [], outputs: retained },
        retained.map((path) => join(src, path)),
        cancelled.signal,
      );
    }
    const keep = new Set(
      job.manifest.flatMap((entry) => {
        const parts = entry.path.split('/');
        return parts.map((_, index) => parts.slice(0, index + 1).join('/'));
      }),
    );
    const removeUnknown = (directory: string, prefix: string) => {
      for (const name of readdirSync(directory)) {
        if (!prefix && name === '.git') continue;
        const path = prefix ? `${prefix}/${name}` : name;
        const absolute = join(directory, name);
        if (retained.includes(path)) continue;
        if (!keep.has(path) && !retained.some((output) => output.startsWith(`${path}/`)))
          rmSync(absolute, { recursive: true, force: true });
        else if (lstatSync(absolute).isDirectory()) removeUnknown(absolute, path);
      }
    };
    removeUnknown(src, '');
  }
  const next: MirrorRecord = {};
  const wanted = new Set<string>();
  let written = 0;
  for (const entry of job.manifest.toSorted((a, b) => a.path.split('/').length - b.path.split('/').length)) {
    wanted.add(entry.path);
    if (verify) ensureParents(src, entry.path);
    const target = join(src, entry.path);
    const known = previous[entry.path];
    let stat = null;
    try {
      stat = lstatSync(target);
    } catch {}
    const matches =
      stat &&
      (entry.kind === 'directory'
        ? stat.isDirectory()
        : verify || job.native
          ? (entry.kind === 'link' ? stat.isSymbolicLink() : stat.isFile()) &&
            createHash('sha256')
              .update(entry.kind === 'link' ? readlinkSync(target) : readFileSync(target))
              .digest('hex') === entry.sha256 &&
            (entry.kind === 'link' || (stat.mode & 0o111) === (entry.kind === 'exec' ? 0o111 : 0))
          : known?.sha256 === entry.sha256 &&
            known.kind === entry.kind &&
            stat.mtimeMs === known.mtimeMs &&
            stat.size === known.size);
    if (stat && matches) {
      next[entry.path] = { sha256: entry.sha256, kind: entry.kind, mtimeMs: stat.mtimeMs, size: stat.size };
      continue;
    }
    ensureParents(src, entry.path);
    if (stat) rmSync(target, { recursive: true, force: true });
    const blob = blobPath(job.blobs, entry.sha256);
    if (entry.kind === 'directory') {
      mkdirSync(target);
    } else if (entry.kind === 'link') {
      symlinkSync(readFileSync(blob, 'utf8'), target);
    } else {
      if (statSync(blob).size < CLONE_MIN_BYTES) copyFileSync(blob, target, constants.COPYFILE_FICLONE);
      else await cloneJobCopy(blob, target);
      chmodSync(target, entry.kind === 'exec' ? 0o755 : 0o644);
    }
    const after = lstatSync(target);
    next[entry.path] = { sha256: entry.sha256, kind: entry.kind, mtimeMs: after.mtimeMs, size: after.size };
    written += 1;
  }
  const untracked = job.native
    ? []
    : runGit(['ls-files', '-z', '-o', '--exclude-standard'], {
        untrimmed: true,
        timeoutMs: 120_000,
      })
        .split('\0')
        .filter(Boolean);
  let removed = 0;
  for (const path of new Set([...untracked, ...Object.keys(previous)])) {
    if (
      wanted.has(path) ||
      retained.some((output) => output === path || output.startsWith(`${path}/`)) ||
      !realParents(src, path)
    )
      continue;
    try {
      rmSync(join(src, path), { force: true, ...(job.native ? { recursive: true } : {}) });
      removed += 1;
    } catch {}
  }
  const tmp = `${recordFile}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(next));
    renameSync(tmp, recordFile);
  } catch (error) {
    try {
      rmSync(tmp, { force: true });
    } catch {}
    throw error;
  }
  if (test) writeFileSync(dirty, '');
  else if (verify) rmSync(dirty, { force: true });
  return { written, removed, record: next };
}

// @ref LLP 0009#repository-ownership-and-cleanup -- only mirror file operations and private Git run here
async function prepareMirror(job: MirrorJob, checkout: string, test = false) {
  try {
    cancelled.signal.throwIfAborted();
    if (process.platform !== 'win32') ensureCheckout(job.area, checkout, job);
    const src = realpathSync(checkout);
    const commands = mirrorGit(src);
    initializeMirror(src, commands);
    const mirrored = await materialize(job, src, commands.run, test);
    cancelled.signal.throwIfAborted();
    const root = join(src, job.project);
    const realSrc = realpathSync(src);
    const realRoot = realpathSync(root);
    if (realRoot !== realSrc && !realRoot.startsWith(`${realSrc}${sep}`))
      return { problem: { code: 'bad-project', message: `${job.project} leaves the checkout.` } };
    return { src, root, realSrc, realRoot, mirrored };
  } catch (error) {
    if (error instanceof Error && 'reportCleanup' in error) throw error;
    cancelled.signal.throwIfAborted();
    const reason = error instanceof Error ? error.message : String(error);
    return { problem: { code: 'mirror-prepare', message: `Cannot prepare the worker's Git mirror: ${reason}` } };
  }
}

// Git update-index can run the mirror's configured clean filters, so failures here cannot acknowledge cleanup.
function indexNativeMirror(job: WorkerJob, src: string): void {
  if (!job.native) return;
  const indexed = job.manifest.filter((entry) => entry.kind !== 'directory').map((entry) => `${entry.path}\0`);
  if (indexed.length)
    mirrorGit(src).run(['update-index', '--add', '--info-only', '-z', '--stdin'], {
      write: true,
      input: indexed.join(''),
      timeoutMs: 120_000,
    });
}

/** The synced files whose content no longer matches the manifest, such as a lockfile pod install rewrote. */
function rewrittenFiles(src: string, manifest: readonly ManifestEntry[], record: MirrorRecord): string[] {
  return manifest.flatMap((entry) => {
    if (entry.kind === 'directory') return [];
    const target = join(src, entry.path);
    const stat = lstatSync(target, { throwIfNoEntry: false });
    const known = record[entry.path];
    if (stat && known && stat.mtimeMs === known.mtimeMs && stat.size === known.size) return [];
    if (!stat) return [entry.path];
    const content = stat.isSymbolicLink() ? readlinkSync(target) : stat.isFile() ? readFileSync(target) : null;
    return content !== null && createHash('sha256').update(content).digest('hex') === entry.sha256 ? [] : [entry.path];
  });
}

function namedList(names: readonly string[]): string {
  const shown = names.slice(0, 3).join(', ');
  return names.length > 3 ? `${shown} and ${names.length - 3} more` : shown;
}

function fingerprintMismatch(
  job: WorkerJob,
  there: string,
  sources: readonly Input[],
  mutated: { steps: readonly string[]; files: readonly string[] },
  node: string,
): string {
  const changes = job.expectedSources
    ? diffInputs(
        job.expectedSources.map(({ id, kind, hash }) => ({ name: id, kind, hash })),
        sources,
      )
    : [];
  const differing = changes.map((change) => change.name);
  const client = job.fingerprintRuntime?.node;
  // @ref LLP 0009#node-versions-of-client-and-worker -- only evaluated sources blame a Node difference
  const evaluated =
    changes.length > 0 &&
    !mutated.files.length &&
    changes.every((change) => change.kind === 'config' || change.kind === 'autolinking');
  const nodeNote =
    !client || client === node
      ? []
      : evaluated
        ? [
            `the likely cause is Node: the worker evaluates the fingerprint with Node ${node} and this machine with Node ${client}, and only sources Stim evaluates with Node differ; pin the project's Node (.nvmrc) to a version both machines have installed`,
          ]
        : [`the worker evaluates the fingerprint with Node ${node}, this machine with Node ${client}`];
  return [
    `the checkout there fingerprints ${there.slice(0, 12)}, here ${job.expectedFingerprint?.slice(0, 12)}`,
    ...(mutated.files.length ? [`${mutated.steps.join(' and ')} there rewrote ${namedList(mutated.files)}`] : []),
    ...(differing.length ? [`differing sources: ${namedList(differing)}`] : []),
    ...nodeNote,
  ].join('; ');
}

function fingerprintRefusal(
  job: WorkerJob,
  iosDir: string,
  built: { hash: string; sources: readonly Input[] },
  mutated: () => { steps: readonly string[]; files: readonly string[] },
  node: string,
): string | null {
  if (built.hash === job.expectedFingerprint) return null;
  if (job.podsOnWorker && job.expectedSources && mutated().steps.includes('pod install')) {
    const changes = diffInputs(
      job.expectedSources.map(({ id, kind, hash }) => ({ name: id, kind, hash })),
      built.sources,
    );
    const lock = iosDir === '.' ? 'Podfile.lock' : `${iosDir}/Podfile.lock`;
    if (changes.length > 0 && changes.every((change) => change.kind === 'file' && change.name === lock)) return null;
  }
  return fingerprintMismatch(job, built.hash, built.sources, mutated(), node);
}

/**
 * Puts the Node that `root`, or the nearest directory above it in `src`, pins first on this worker's `PATH`, and
 * reports which Node the build runs on.
 */
function useProjectNode(root: string, src: string, platform: WorkerJob['platform']): void {
  const node = withProjectNode(root, process.env, { top: src });
  if (node.pinned) process.env.PATH = node.env.PATH;
  note(
    'deps',
    node.pinned ? projectNodeLine(node.pinned) : `Node ${pathNodeVersion(process.env) ?? 'unknown'} on PATH`,
  );
  if (platform === 'android') {
    const home = process.env.GRADLE_USER_HOME;
    if (!home) throw new Error('Android worker requires its owned GRADLE_USER_HOME');
    const identity = getExecutor().runFile(
      'node',
      ['-p', 'JSON.stringify([process.execPath, process.versions.node])'],
      {
        timeoutMs: 5000,
      },
    );
    // Gradle retains the JDK's original executable PATH: https://github.com/gradle/gradle/issues/28110.
    process.env.PATH = [dirname(JSON.parse(identity)[0]), process.env.PATH].join(delimiter);
    process.env.GRADLE_USER_HOME = join(
      home,
      `n${createHash('sha256').update('canonical-node-path\0').update(identity).digest('hex').slice(0, 12)}`,
    );
    removeDaemonIdleOverride();
  }
}

/**
 * Names the `node` first on this worker's `PATH` in `<iosDir>/.xcode.env.local`. React Native's `with-environment.sh`
 * runs Xcode's script phases on that file's `NODE_BINARY`, and its CocoaPods setup writes the file only when it is
 * missing, so a file left from an earlier job, or one recording a Homebrew Cellar path, would otherwise win.
 */
function useXcodeNode(iosDir: string): void {
  const node = (process.env.PATH ?? '')
    .split(delimiter)
    .filter(Boolean)
    .map((dir) => join(dir, 'node'))
    .find((path) => statSync(path, { throwIfNoEntry: false })?.isFile());
  if (!node || !existsSync(iosDir)) return;
  const file = join(iosDir, '.xcode.env.local');
  const line = `export NODE_BINARY='${node.replaceAll("'", "'\\''")}'`;
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const next = /^export NODE_BINARY=.*$/m.test(text)
    ? text.replace(/^export NODE_BINARY=.*$/gm, () => line)
    : `${text}${text && !text.endsWith('\n') ? '\n' : ''}${line}\n`;
  if (next !== text) writeFileSync(file, next);
}

/** Installs JavaScript dependencies when the lockfile, or the install command, changed since the last install. */
// @ref LLP 0009#worker-dependency-installs -- a package.json or patch changed since the last install means a clean install
async function ensureDependencies(
  job: Pick<WorkerJob, 'area' | 'project' | 'manifest'>,
  src: string,
  plugin?: { bun?: string },
): Promise<void> {
  const project = relative(src, realpathSync(join(src, job.project)));
  const install = dependencyInstall(src, project, process.env, plugin?.bun);
  if (!install) {
    if (plugin)
      throw new Error('The app declares JavaScript packages but has no supported lockfile in the synced checkout.');
    return;
  }
  const { command, args, lockfile } = install;
  const marker = join(job.area, install.marker);
  const record = `${marker}.inputs`;
  const installed = () => writeFileSync(join(job.area, 'lockfile'), lockfile);
  const prefix = install.dir === '.' ? '' : `${install.dir.split(sep).join('/')}/`;
  const manifests = job.manifest.filter(
    ({ path }) =>
      path.startsWith(prefix) &&
      !`/${path}`.includes('/node_modules/') &&
      (path.endsWith('.patch') || path.split('/').at(-1) === 'package.json'),
  );
  const inputs = createHash('sha256')
    .update(
      manifests
        .map(({ path, sha256 }) => `${path}\0${sha256}`)
        .toSorted()
        .join('\n'),
    )
    .digest('hex');
  let current = false;
  try {
    current = readFileSync(record, 'utf8') === `${inputs} ${statSync(marker).mtimeMs}`;
  } catch {}
  const clean = existsSync(join(src, install.dir, 'node_modules')) && !current;
  if (clean) {
    rmSync(record, { force: true });
    const synced = new Set(
      job.manifest.flatMap(({ path }) => {
        const at = `/${path}/`.indexOf('/node_modules/');
        return at < 0 ? [] : [`/${path}`.slice(0, at)];
      }),
    );
    const root = install.dir.split(sep).join('/');
    for (const dir of [
      ...manifests
        .filter(({ path }) => path.endsWith('package.json'))
        .map(({ path }) => dirname(path))
        .filter((member) => member !== root),
      root,
    ])
      if (!synced.has(dir === '.' ? '' : `/${dir}`))
        rmSync(join(src, dir, 'node_modules'), { recursive: true, force: true });
  } else if (reusableDependencies(job.area, job.project, lockfile, process.env, plugin?.bun)) return installed();
  note(
    'deps',
    `${clean ? 'clean ' : ''}${command} ${args.join(' ')}${install.dir === '.' ? '' : ` in ${install.dir}`}`,
  );
  rmSync(marker, { force: true });
  const cwd = join(src, install.dir);
  if (plugin) {
    const env =
      command === plugin.bun
        ? { ...process.env, BUN: command, PATH: [dirname(command), process.env.PATH].filter(Boolean).join(delimiter) }
        : withProjectNode(join(src, project), process.env, { top: src }).env;
    await getExecutor().runFileAsync(command, args, {
      cwd,
      env: { ...env, CI: '1' },
      omitEnv: ['STIM_ACCESS_TICKET'],
      signal: cancelled.signal,
      timeoutMs: 300_000,
      cleanupOnExit: true,
    });
  } else await installWorkerPackages(command, args, cwd);
  writeFileSync(marker, install.digest);
  writeFileSync(record, `${inputs} ${statSync(marker).mtimeMs}`);
  installed();
}

async function installWorkerPackages(command: string, args: string[], cwd: string): Promise<void> {
  const child = getExecutor().spawn(command, args, {
    cwd,
    env: { ...process.env, CI: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const tail: string[] = [];
  const keep = (chunk: Buffer) => {
    tail.push(...String(chunk).split('\n').filter(Boolean));
    tail.splice(0, Math.max(0, tail.length - 5));
  };
  child.stdout?.on('data', keep);
  child.stderr?.on('data', keep);
  const code = await new Promise<number | null>((resolve, reject) => {
    child.on('error', reject);
    child.on('exit', resolve);
  });
  if (code !== 0) throw new Error(`${command} ${args.join(' ')} exited with ${code}: ${tail.join(' | ')}`);
}

/** The labels of the simulators offloaded builds create and delete, which another build must not borrow. */
const JOB_SIMULATOR = /^stim-(?:build|exact)-/;

/**
 * Names the simulator `xcodebuild` builds for on `runtime`. The generic simulator destination compiles arm64 and
 * x86_64, so the worker names an available iPhone simulator there, or creates one in this build's Stim home when the
 * runtime has none. It is a build destination only: nothing boots or installs on it.
 */
async function iosDestination(
  job: WorkerJob,
  runtime: string,
): Promise<{ target: string; simulator?: JobSimulator } | { code: string; message: string }> {
  let listed: {
    devices?: Record<
      string,
      Array<{ udid: string; name?: string; deviceTypeIdentifier: string; isAvailable: boolean }>
    >;
  } = {};
  try {
    listed = JSON.parse(
      getExecutor().runFileQuiet('xcrun', ['simctl', 'list', 'devices', 'available', '-j'], { timeoutMs: 20_000 }) ??
        '{}',
    );
  } catch {}
  const device = (listed.devices?.[runtime] ?? []).find(
    (each) => availableIphone(each) && !JOB_SIMULATOR.test(each.name ?? ''),
  );
  if (device) return { target: `id=${device.udid}` };
  let installed: IosRuntime | undefined;
  try {
    installed = (await listIosRuntimesAsync()).find((each) => each.identifier === runtime);
  } catch (error) {
    return {
      code: 'destination-simulator',
      message: `Could not list the simulator runtimes to build for ${runtime}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const pick = installed ? pickDefaultIosCreation([], [installed]) : null;
  if (!installed || !pick)
    return { code: 'no-runtime', message: `The ${runtime} simulator runtime is not installed here.` };
  // @ref LLP 0013#a-build-destination-the-build-creates -- created in the job's home, never booted, deleted when the build ends
  note('build', `creating a simulator on ${runtime} to build for`);
  try {
    const simulator = await jobSimulator(`build-${job.job.slice(0, 8)}`, {
      ...pick,
      deviceType: installed.supportedDeviceTypes.find((each) => each.identifier === pick.deviceTypeId)?.name ?? null,
      runtime: installed.version,
    });
    return { target: `id=${simulator.udid}`, simulator };
  } catch (error) {
    return {
      code: 'destination-simulator',
      message: `Could not create a simulator on ${runtime} to build for: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/**
 * Writes `name` under `dir` to `archive` as a gzip tarball at compression level 1. Node does the gzip because tar's
 * compression-level flags differ between bsdtar (macOS, Windows) and GNU tar (Linux).
 */
async function packArchive(archive: string, dir: string, name: string): Promise<void> {
  const child = getExecutor().spawn('tar', ['-cf', '-', '-C', dir, name], { stdio: ['ignore', 'pipe', 'pipe'] });
  const tarball = child.stdout;
  if (!tarball) throw new Error('tar opened no output stream.');
  const stderr: string[] = [];
  child.stderr?.on('data', (chunk: Buffer) => stderr.push(String(chunk)));
  let spawnError: Error | null = null;
  const exited = new Promise<number | null>((resolve) => {
    child.once('error', (error) => {
      spawnError = error;
      resolve(null);
    });
    child.once('close', resolve);
  });
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), 600_000);
  try {
    await pipeline(tarball, createGzip({ level: 1 }), createWriteStream(archive), { signal: timeout.signal });
  } catch (error) {
    child.kill('SIGKILL');
    await exited;
    throw timeout.signal.aborted ? new Error('Packing the artifact did not finish within 10 minutes.') : error;
  } finally {
    clearTimeout(timer);
  }
  const code = await exited;
  if (spawnError) throw spawnError;
  if (code !== 0) throw new Error(`tar exited with ${code}: ${stderr.join('').trim().slice(-500)}`);
}

async function sha256Of(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

function replayEnvironment(job: WorkerJob, project: string) {
  if (
    !job.fingerprintEnv ||
    !job.fingerprintRuntime ||
    !job.expectedSources ||
    !job.fingerprintNative ||
    !job.fingerprintLayout
  )
    return 'The build has no fingerprint replay description.';
  const roots = { project, install: installRoot(project) };
  const clientEnv = materializeFingerprintEnv(job.fingerprintEnv, (path) => resolveReplayEnvPath(path, roots));
  if (!clientEnv) return 'The fingerprint environment contains an invalid path.';
  const embedded = job.expectedSources.some((source) => source.id === 'env@embed:*');
  return {
    env: jobEnv(process.env, clientEnv, embedded),
    native: job.fingerprintNative,
    sources: job.expectedSources,
  };
}

function replayLayout(job: WorkerJob, platform: 'ios' | 'android', root: string, source: string) {
  let iosProject: IosProjectDir;
  try {
    iosProject = iosProjectDirSetting({ ios: { projectPath: job.iosProjectPath ?? undefined } }, root);
  } catch (error) {
    return { error: (error as Error).message } as const;
  }
  let androidLayout: AndroidLayout;
  try {
    androidLayout = androidLayoutSetting(
      { android: { gradleRoot: job.android?.gradleRoot ?? undefined, module: job.android?.module ?? undefined } },
      root,
      source,
    );
  } catch (error) {
    return { error: (error as Error).message } as const;
  }
  const target = {
    platform,
    iosProjectPath: iosProject.relative,
    androidLayout,
    ...(job.fingerprintInputs ? { fingerprintInputs: job.fingerprintInputs } : {}),
  };
  if (!isDeepStrictEqual(targetLayout(target), job.fingerprintLayout))
    return { error: 'The worker native layout differs from the client.', layoutMismatch: true } as const;
  return { iosProject, androidLayout, target } as const;
}

async function prepareReplayNative(
  job: WorkerJob,
  platform: 'ios' | 'android',
  root: string,
  source: string,
  initial: Fingerprint,
  iosProject: IosProjectDir,
  log: NdjsonWriter,
  time: Timer,
): Promise<string[] | { code: string; message: string }> {
  const plan = planPrebuild(root, platform, { isExpo: job.isExpo, fingerprint: initial.hash, native: initial.native });
  if (plan === 'refuse') {
    const refusal = prebuildPlanRefusal(root, platform);
    return { code: 'prebuild-refused', message: `${refusal.message} ${refusal.remedy}` };
  }
  const mutations: string[] = [];
  if (plan === 'generate' || plan === 'regenerate') {
    note('prebuild', plan === 'generate' ? `generating ${platform}/` : `regenerating ${platform}/ with --clean`);
    recordPrebuild(root, platform, null);
    const result = await time('prebuildMs', () => runPrebuild(root, platform, log, { clean: plan === 'regenerate' }));
    if (result?.failed)
      return {
        code: 'prebuild-failed',
        message: [result.reason ?? 'expo prebuild failed.', unmetNodePin(root, process.env, { top: source })]
          .filter(Boolean)
          .join(' '),
      };
    mutations.push('expo prebuild');
  }
  if (platform === 'ios') {
    useXcodeNode(iosProject.dir);
    const podState = readPodState(root, iosProject.dir);
    const pods = podAction(
      podState,
      podsAreStale(podState.lockText, podState.manifestText, podState.dir, podState.podfileChecksum),
      { autolinkingChanged: job.podsOnWorker === true && podsAutolinkingChanged(root, podState.dir, initial.inputs) },
    );
    if (pods.install) {
      note('pods', `${pods.reason ?? 'Pods are stale'} -> pod install`);
      // CocoaPods refuses an external-source pod such as hermes-engine whose version differs from the one stored here
      rmSync(join(iosProject.dir, 'Pods', 'Local Podspecs'), { recursive: true, force: true });
      let result;
      try {
        result = await time('podsMs', () =>
          withAmbientContext(processContext(root, cancelled.signal), () =>
            runPodInstall(root, log, { directory: iosProject.dir, onHeartbeat: (line) => note('pods', line) }),
          ),
        );
      } catch (error) {
        if (error instanceof ClaimRefusedError || error instanceof ClaimUnavailableError) {
          return { code: 'pods-failed', message: error.message };
        }
        throw error;
      }
      if (result?.failed) return { code: 'pods-failed', message: result.reason ?? 'pod install failed.' };
      await recordPodsAutolinking(root, podState.dir, initial.inputs).catch(() => {});
      mutations.push('pod install');
    }
  }
  return mutations;
}

function desktopBuild(platform: WorkerJob['platform']): platform is 'windows' | 'linux' | 'macos' {
  return platform === 'linux' || platform === 'windows' || platform === 'macos';
}

async function build(job: WorkerJob): Promise<WorkerResult> {
  const timings: WorkerTimings = {
    syncMs: 0,
    depsMs: 0,
    prebuildMs: 0,
    podsMs: 0,
    fingerprintMs: 0,
    buildMs: 0,
    packageMs: 0,
  };
  const time = async <T>(key: keyof WorkerTimings, run: () => T | Promise<T>): Promise<T> => {
    const started = Date.now();
    try {
      return await run();
    } finally {
      timings[key] += Date.now() - started;
    }
  };
  const failed = (code: string, message: string): WorkerResult => ({ ok: false, code, message, timings });
  await deleteLeftoverSimulators();
  const checkout = join(job.area, 'src');
  if (process.platform === 'win32') ensureCheckout(job.area, checkout, job);
  const prepared = await time('syncMs', () => prepareMirror(job, checkout));
  if (prepared.problem) return failed(prepared.problem.code, prepared.problem.message);
  const { src, root, realSrc, realRoot, mirrored } = prepared;
  await time('syncMs', () => indexNativeMirror(job, src));
  const log = relayWriter(join(job.area, 'build.ndjson'));

  note('sync', `${job.manifest.length} files, ${mirrored.written} written, ${mirrored.removed} removed`);
  let fingerprint: string | null;
  let compiled: Compiled;
  if (job.native?.provider === 'gradle') {
    if (job.platform !== 'android' || job.expectedFingerprint !== null)
      return failed(
        'unsupported-provider',
        'Native Gradle needs an Android request with no reusable artifact identity.',
      );
    const selected = projectRegistry.selectAndroid(root);
    if ('problem' in selected || selected.id !== 'native-android')
      return failed('provider-mismatch', 'The transferred project did not select the native Android integration.');
    if (!(await verifyGradleTransfer(src, job.project, job.native.inputs, job.manifest, job.native.sourceDigest)))
      return failed('source-mismatch', 'The materialized native inputs do not match the source transfer.');
    compiled = await compileNativeAndroid(job, root, log, time);
    if (!compiled.ok) return failed(compiled.code, compiled.message);
    try {
      if (!(await verifyGradleTransfer(src, job.project, job.native.inputs, job.manifest, job.native.sourceDigest)))
        throw new Error('The native source changed while the worker compiled it.');
    } catch (error) {
      if (error instanceof Error && 'reportCleanup' in error) throw error;
      if (compiled.temporary) rmSync(compiled.temporary, { recursive: true, force: true });
      return failed('source-moved', (error as Error).message);
    }
    fingerprint = null;
  } else if (job.native) {
    if (job.platform !== 'ios' || job.native.provider !== 'xcode')
      return failed('unsupported-provider', 'The worker does not implement this native provider.');
    const selected = projectRegistry.selectIos(root);
    if ('problem' in selected || selected.id !== 'native-xcode')
      return failed('provider-mismatch', 'The transferred project did not select the native Xcode integration.');
    let metadataDirectories: string[];
    try {
      metadataDirectories = nativeXcodeMetadataDirectories(
        selectNativeXcodeProject(root, job.scheme ?? undefined, job.configuration ?? undefined),
      );
      if (!(await verifyNativeTransfer(src, job.manifest, job.native.sourceDigest, metadataDirectories)))
        return failed('source-mismatch', 'The materialized native inputs do not match the source transfer.');
    } catch (error) {
      if (error instanceof Error && 'reportCleanup' in error) throw error;
      return failed('source-mismatch', (error as Error).message);
    }
    const native = job.native;
    const refused = await time('fingerprintMs', () =>
      nativeIdentityRefusal(job, native, root, () => selected.load({})),
    );
    if (refused) return failed('identity-mismatch', refused);
    compiled = await compileNativeIos(job, root, log, time);
    if (!compiled.ok) return failed(compiled.code, compiled.message);
    try {
      if (!(await verifyNativeTransfer(src, job.manifest, job.native.sourceDigest, metadataDirectories)))
        throw new Error('The native source changed while the worker compiled it.');
    } catch (error) {
      if (error instanceof Error && 'reportCleanup' in error) throw error;
      if (compiled.temporary) rmSync(compiled.temporary, { recursive: true, force: true });
      return failed('source-moved', (error as Error).message);
    }
    fingerprint = job.expectedFingerprint;
  } else if (desktopBuild(job.platform) || job.plugin) {
    fingerprint = job.expectedFingerprint;
    compiled = await compileSyncedManifest(job, root, realRoot, log, time);
  } else {
    const replaySettings = replayEnvironment(job, realRoot);
    if (typeof replaySettings === 'string') return failed('bad-request', replaySettings);
    const { env } = replaySettings;
    for (const name of Object.keys(process.env)) if (!Object.hasOwn(env, name)) delete process.env[name];
    Object.assign(process.env, env);
    useProjectNode(realRoot, realSrc, job.platform);
    const nodeFailed = (code: string, message: string) =>
      failed(code, [message, unmetNodePin(realRoot, process.env, { top: realSrc })].filter(Boolean).join(' '));
    try {
      await time('depsMs', () => ensureDependencies(job, src));
    } catch (error) {
      if (error instanceof Error && 'reportCleanup' in error) throw error;
      return nodeFailed('deps-failed', (error as Error).message);
    }

    const runtime = fingerprintRuntime(realRoot, process.env);
    if (isUncertain(runtime))
      return failed('fingerprint-runtime', `The worker cannot identify its fingerprint runtime: ${runtime.uncertain}`);
    // @ref LLP 0009#node-versions-of-client-and-worker -- a Node difference alone does not refuse
    if (
      runtime.evaluator !== job.fingerprintRuntime?.evaluator ||
      !isDeepStrictEqual(runtime.packages, job.fingerprintRuntime.packages)
    )
      return failed(
        'fingerprint-runtime',
        'The worker fingerprint evaluator or its project packages differ from the client.',
      );

    const platform = job.platform;
    const layout = replayLayout(job, platform, realRoot, realSrc);
    if (layout.error !== undefined)
      return failed('layoutMismatch' in layout ? 'fingerprint-layout' : 'bad-request', layout.error);
    const { iosProject, androidLayout, target } = layout;
    const replay = (allowChanges = false) =>
      computeFingerprint(realRoot, target, {
        env: process.env,
        embedMode:
          platform === 'android'
            ? isReleaseVariant(job.android?.variant)
              ? 'production'
              : 'development'
            : isReleaseConfiguration(job.configuration)
              ? 'production'
              : 'development',
        replay: {
          native: replaySettings.native,
          sources: replaySettings.sources,
          ...(job.fingerprintPodspecs ? { podspecs: job.fingerprintPodspecs } : {}),
          allowChanges,
        },
        signal: cancelled.signal,
      });
    const initial = await time('fingerprintMs', () => replay());
    if (isUncertain(initial)) return failed('no-fingerprint', initial.uncertain);
    if (initial.hash !== job.expectedFingerprint)
      return failed(
        'fingerprint-mismatch',
        fingerprintMismatch(job, initial.hash, initial.inputs, { steps: [], files: [] }, runtime.node),
      );
    const mutations = await prepareReplayNative(job, platform, realRoot, realSrc, initial, iosProject, log, time);
    if (!Array.isArray(mutations)) return failed(mutations.code, mutations.message);
    fingerprint = initial.hash;
    let sources = initial.inputs;
    if (mutations.length) {
      const after = await time('fingerprintMs', () => replay(true));
      if (isUncertain(after))
        return failed('no-fingerprint', `No fingerprint after ${mutations.join(', ')}: ${after.uncertain}`);
      fingerprint = after.hash;
      sources = after.inputs;
      if (mutations.includes('expo prebuild')) recordPrebuild(realRoot, platform, after.hash);
      if (mutations.includes('expo prebuild') && mutations.includes('pod install'))
        await recordPodsAutolinking(realRoot, readPodState(realRoot, iosProject.dir).dir, after.inputs).catch(() => {});
    }
    const refused = fingerprintRefusal(
      job,
      iosProject.relative,
      { hash: fingerprint, sources },
      () => ({
        steps: mutations,
        files: mutations.length ? rewrittenFiles(src, job.manifest, mirrored.record) : [],
      }),
      runtime.node,
    );
    if (refused) return failed('fingerprint-mismatch', refused);

    const tools = job.cacheArtifact ? await reactNativeArtifactToolchain(platform, realRoot, iosProject.dir) : null;
    const query = tools ? reactNativeBuildQuery(job, fingerprint, job.project, tools) : null;
    const receipt = query ? reactNativeArtifactReceipt(query, tools) : null;
    const reused = await reuseRetained(job, query, mutations, time);
    if (reused) return { ok: true, artifact: reused, fingerprint, reused: true, compilationCache: {}, timings };
    compiled =
      platform === 'android'
        ? await compileAndroid(job, realRoot, log, time, androidLayout)
        : await compileIos(job, realRoot, log, time);
    if (!compiled.ok) return failed(compiled.code, compiled.message);
    const builtFingerprint = fingerprint;
    const settled = await time('fingerprintMs', () => replay(true));
    if (isUncertain(settled) || settled.hash !== builtFingerprint)
      return failed('fingerprint-moved', 'The inputs changed during the build there.');
    const after =
      query && receipt
        ? reactNativeArtifactReceipt(query, await reactNativeArtifactToolchain(platform, realRoot, iosProject.dir))
        : null;
    if (receipt && after && isDeepStrictEqual(receipt, after)) compiled.reactNativeArtifact = receipt;
  }
  if (!compiled.ok) return failed(compiled.code, compiled.message);
  return packageCompiledArtifact(job, compiled, fingerprint, timings, time);
}

async function packageCompiledArtifact(
  job: WorkerJob,
  compiled: Extract<Compiled, { ok: true }>,
  fingerprint: string | null,
  timings: WorkerTimings,
  time: Timer,
): Promise<WorkerResult> {
  let copyCleanupUnresolved = false;
  try {
    const out = join(job.area, 'out', job.job);
    if (!desktopBuild(job.platform)) rmSync(out, { recursive: true, force: true });
    mkdirSync(out, { recursive: true });
    const archive = join(out, 'app.tgz');
    const name = basename(compiled.path);
    if (job.platform === 'ios' || job.platform === 'android') {
      try {
        await cloneJobCopy(compiled.path, join(out, name));
      } catch (error) {
        copyCleanupUnresolved = unresolvedCleanup(error);
        throw error;
      }
    }
    await time('packageMs', () => packArchive(archive, dirname(compiled.path), name));
    const sha256 = await time('packageMs', () => sha256Of(archive));
    return {
      ok: true,
      artifact: {
        path: archive,
        name,
        size: statSync(archive).size,
        sha256,
        prefixMapped: compiled.prefixMapped,
      },
      fingerprint,
      ...(compiled.androidPackage ? { androidPackage: compiled.androidPackage } : {}),
      ...(job.native ? { sourceDigest: job.native.sourceDigest } : {}),
      ...(compiled.cacheArtifact ? { cacheArtifact: compiled.cacheArtifact } : {}),
      ...(compiled.reactNativeArtifact ? { reactNativeArtifact: compiled.reactNativeArtifact } : {}),
      ...(compiled.swiftpmArtifact ? { swiftpmArtifact: compiled.swiftpmArtifact } : {}),
      compilationCache: compiled.cache,
      timings,
    };
  } finally {
    if (compiled.temporary && !copyCleanupUnresolved) rmSync(compiled.temporary, { recursive: true, force: true });
  }
}

type Timer = <T>(key: keyof WorkerTimings, run: () => T | Promise<T>) => Promise<T>;

/** The app stim-server retained under the fingerprint after `mutations`, in place of compiling; null builds. */
async function reuseRetained(
  job: WorkerJob,
  query: ReturnType<typeof reactNativeBuildQuery>,
  mutations: readonly string[],
  time: Timer,
): Promise<Awaited<ReturnType<typeof reusedReactNativeArtifact>>> {
  if (!query) return null;
  try {
    const reused = await time('packageMs', () =>
      reusedReactNativeArtifact(job, query, join(job.area, 'out', job.job), AbortSignal.timeout(600_000)),
    );
    if (reused) note('cache', `hit ${query.fingerprint.slice(0, 12)} (post-${mutations.join(', ')} key)`);
    return reused;
  } catch (error) {
    note('cache', `could not reuse the retained app: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

type Compiled =
  | {
      ok: true;
      path: string;
      prefixMapped?: boolean;
      cache: CompilationCacheActivity | CcacheActivity | Record<string, never>;
      temporary?: string;
      androidPackage?: string;
      cacheArtifact?: { identity: { hash: string; key: string }; receipt: NativeGradleArtifactReceipt };
      reactNativeArtifact?: NonNullable<ReturnType<typeof reactNativeArtifactReceipt>>;
      swiftpmArtifact?: Awaited<ReturnType<typeof swiftpmWorkerArtifactSnapshot>>;
    }
  | { ok: false; code: string; message: string };

function differingParameters(here: unknown, there: unknown, path: string): string[] {
  if (JSON.stringify(here) === JSON.stringify(there)) return [];
  if (!isJsonObject(here) || !isJsonObject(there)) return [path];
  return [...new Set([...Object.keys(here), ...Object.keys(there)])]
    .toSorted()
    .flatMap((key) => differingParameters(here[key], there[key], `${path}.${key}`));
}

function unused(): never {
  throw new Error('The native identity check does not prepare or compile.');
}

async function nativeIdentityRefusal(
  job: WorkerJob,
  native: Extract<WorkerJob['native'], { provider: 'xcode' }>,
  root: string,
  load: () => Promise<IosProject>,
): Promise<string | null> {
  if (!job.optimizations) return 'The native Xcode build has no compiler options.';
  try {
    const recipe = (await load()).artifact({
      root,
      logFile: join(job.area, 'build.ndjson'),
      configuration: job.configuration,
      ...(job.scheme ? { buildScheme: job.scheme } : {}),
      target: {
        udid: null,
        destination: 'generic/platform=iOS Simulator',
        sdk: 'iphonesimulator',
        arch: native.arch,
        keyArch: native.arch,
        offloadRuntime: () => job.runtime,
        offloadRefusal: null,
      },
      device: null,
      optimizations: job.optimizations,
      cache: { read: true, write: true, remote: false },
      phase: unused,
      note: unused,
      logWriter: unused,
      estimates: unused,
      step: unused,
      setPodsMs: unused,
    });
    const identity = await recipe.identity();
    if ('cacheIneligible' in identity) return `This Mac cannot key the native build: ${identity.cacheIneligible}`;
    if (identity.key === native.cacheKey) return null;
    const here = recipe.offload?.request(job.runtime ?? '').native?.snapshot.parameters;
    const differing = differingParameters(native.parameters, here, 'parameters');
    return differing.length
      ? `This Mac keys the native build differently in ${differing.join(', ')}.`
      : 'This Mac keys the native build differently from the same parameters.';
  } catch (error) {
    return `This Mac cannot key the native build: ${(error as Error).message}`;
  }
}

/**
 * Makes `<area>/src` a link to `<area>/checkout/<name>`: a plugin such as Exact names what it generates after the real
 * name of the app directory, so the app must build in a directory named like the client's. The checkout sits as many
 * folders below the area as the app's relative path to its second checkout climbs above it, so that path ends inside
 * the area. An existing `src` directory, or the checkout an earlier link pointed at, moves there.
 */
function pluginCheckout(area: string, name: string, link: string | null): void {
  const src = join(area, 'src');
  const climbs = (link?.match(/^(?:\.\.\/)+/)?.[0].length ?? 0) / 3;
  const target = join('checkout', ...Array<string>(Math.max(0, climbs - 2)).fill('up'), name);
  const dest = join(area, target);
  const stat = lstatSync(src, { throwIfNoEntry: false });
  const current = stat?.isSymbolicLink() ? readlinkSync(src) : null;
  if (current === target) return;
  mkdirSync(dirname(dest), { recursive: true });
  if (!existsSync(dest)) {
    if (current?.startsWith(`checkout${sep}`) && existsSync(join(area, current))) renameSync(join(area, current), dest);
    else if (stat?.isDirectory()) renameSync(src, dest);
    else mkdirSync(dest, { recursive: true });
  }
  rmSync(src, { recursive: !stat?.isSymbolicLink(), force: true });
  symlinkSync(target, src);
}

async function compileSyncedManifest(
  job: WorkerJob,
  root: string,
  realRoot: string,
  log: NdjsonWriter,
  time: Timer,
): Promise<Compiled> {
  const digest = await time('fingerprintMs', () => manifestDigest(job.manifest));
  if (digest !== job.expectedFingerprint)
    return {
      ok: false,
      code: 'fingerprint-mismatch',
      message: `the manifest there fingerprints ${digest.slice(0, 12)}, here ${job.expectedFingerprint?.slice(0, 12)}`,
    };
  if (job.platform === 'windows' || job.platform === 'linux') {
    const platform = job.platform;
    const label = platform === 'linux' ? 'Linux' : 'Windows';
    if (process.platform !== (platform === 'linux' ? 'linux' : 'win32') || !job[platform])
      return {
        ok: false,
        code: 'bad-request',
        message: `${label} builds require a ${label} worker and project settings.`,
      };
    return time('buildMs', () =>
      workerOperation(realRoot, async (context): Promise<Compiled> => {
        try {
          const path = join(job.area, 'out', job.job, label + 'App');
          const progress = (msg: string) => note('build', msg);
          if (platform === 'linux') {
            const plan = resolveLinuxAppPlan(
              realRoot,
              { linux: job.linux },
              resolveLinuxConfiguration(job.configuration),
              context.env,
            );
            await buildLinuxApp(context, context.signal, realRoot, plan, path, log, progress);
          } else {
            const plan = resolveWindowsAppPlan(
              realRoot,
              { windows: job.windows },
              resolveWindowsConfiguration(job.configuration),
            );
            progress(`Building ${plan.product} on Windows`);
            await runWindowsBuildStep(context, context.signal, realRoot, plan.buildCommand, log, progress);
            stageWindowsApp(realRoot, plan.executable, path);
          }
          return { ok: true, path, cache: {} };
        } catch (error) {
          if (error instanceof Error && 'reportCleanup' in error) throw error;
          return {
            ok: false,
            code: platform + '-build-failed',
            message: error instanceof Error ? error.message : String(error),
          };
        }
      }),
    );
  }
  return job.plugin
    ? compilePlugin(job, job.plugin, realRoot, log, time)
    : workerOperation(root, (context) => compileMacos(context, job, root, log, time));
}

function inside(dir: string, path: string): boolean {
  const rel = relative(dir, path);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

const SIBLING_SOURCE = 'stim.exact2-source';
const SIBLING_REFRESHING = 'stim.exact2-refreshing';
const SIBLING_MAKING = '.stim-exact2-';

const AREA_ENTRIES = new Set([
  'src',
  'checkout',
  'home',
  'out',
  'cache',
  'area.json',
  'fingerprint-work',
  'mirror.json',
  'tested',
  'build.ndjson',
  'artifact-cache',
  'macos',
  'lockfile',
  'gradle-outputs.json',
  'last-used',
]);

/** Whether `name`, at the top of a build machine's repository area, is an entry the machine keeps for itself. */
function reservedAreaEntry(name: string): boolean {
  return AREA_ENTRIES.has(name) || name.startsWith('.artifact-fetch-') || name.startsWith(SIBLING_MAKING);
}

/** Copies the second checkout's installed packages, which git leaves out; Exact finds its TypeScript tools there. */
async function copyPackages(from: string, to: string): Promise<void> {
  rmSync(join(to, 'node_modules'), { recursive: true, force: true });
  if (existsSync(join(from, 'node_modules'))) await cloneJobCopy(join(from, 'node_modules'), join(to, 'node_modules'));
}

/**
 * Puts a second checkout at the app's relative path to it, inside the build area, as a plugin's offload asks. For Exact
 * it is exact2: Exact's Cargo manifests name exact2's crates by that path, and Exact names each compiler input by its
 * place under the exact2 directory it runs from (exact2 `scripts/app.mjs` `nameOf`), which Bun resolves through links,
 * so the path holds a real checkout. It shares this machine's checkout's objects, and never lands in the app, on one of
 * the area's own entries, or outside the area. Returns why it cannot.
 */
async function placeSibling(
  area: string,
  root: string,
  link: string,
  checkout: string,
  commit: string,
  { named, made }: { named: string; made: string },
): Promise<string | null> {
  const realArea = realpathSync(area);
  const at = resolvePath(root, link);
  const top = relative(realArea, at).split(sep)[0] ?? '';
  let parent = dirname(at);
  while (!existsSync(parent)) parent = dirname(parent);
  const realParent = realpathSync(parent);
  if (
    !inside(realArea, at) ||
    inside(root, at) ||
    at === join(realArea, 'checkout') ||
    (top !== 'checkout' && reservedAreaEntry(top)) ||
    !inside(realArea, realParent) ||
    inside(root, realParent) ||
    inside(join(realArea, 'home'), realParent)
  )
    return `the app names ${named} at ${link}, which this machine cannot place inside its build area`;
  if (lstatSync(at, { throwIfNoEntry: false })) {
    const source = gitQuiet(area, ['config', '--file', join(at, '.git', 'config'), '--get', SIBLING_SOURCE]);
    if (source === null) return `${at} is not ${made} this machine made`;
    if (source !== checkout) rmSync(at, { recursive: true, force: true });
  }
  const place = async () => {
    if (!existsSync(at)) {
      mkdirSync(dirname(at), { recursive: true });
      for (const left of readdirSync(dirname(at)))
        if (left.startsWith(SIBLING_MAKING)) rmSync(join(dirname(at), left), { recursive: true, force: true });
      const making = mkdtempSync(join(dirname(at), SIBLING_MAKING));
      git(dirname(at), ['clone', '--quiet', '--shared', '--no-checkout', checkout, making], {
        write: true,
        timeoutMs: 120_000,
      });
      git(making, ['config', SIBLING_SOURCE, checkout], { write: true });
      await copyPackages(checkout, making);
      renameSync(making, at);
    }
    const refreshing = gitQuiet(at, ['config', '--local', '--get', SIBLING_REFRESHING]) !== null;
    const head = gitQuiet(at, ['rev-parse', 'HEAD']);
    if (
      refreshing ||
      head !== commit ||
      git(at, ['status', '--porcelain', '--untracked-files=no'], { timeoutMs: 60_000 }) !== ''
    ) {
      if (refreshing || head !== commit) {
        git(at, ['config', SIBLING_REFRESHING, '1'], { write: true });
        await copyPackages(checkout, at);
      }
      git(at, ['checkout', '--quiet', '--force', '--detach', commit], { write: true, timeoutMs: 300_000 });
      if (refreshing || head !== commit) git(at, ['config', '--unset-all', SIBLING_REFRESHING], { write: true });
    }
  };
  try {
    await place();
  } catch (error) {
    if (cancelled.signal.aborted || unresolvedCleanup(error)) throw error;
    rmSync(at, { recursive: true, force: true });
    await place();
  }
  return null;
}

interface JobSimulator {
  udid: string;
  remove(): Promise<void>;
}

/**
 * Creates a simulator this build's Stim home owns. A cancelled build deletes it at once; otherwise `remove` deletes it
 * through teardown.
 */
async function jobSimulator(label: string, choice?: IosCreationChoice): Promise<JobSimulator> {
  cancelled.signal.throwIfAborted();
  const creation = (async () => {
    const created = await createOwnedIosSim(label, {}, choice);
    if (cancelled.signal.aborted) {
      deleteOwnedIosSimNow(created.udid, 1500);
      throw cancelled.signal.reason;
    }
    return created.udid;
  })();
  creations.add(creation);
  let udid: string;
  try {
    udid = await creation;
  } finally {
    creations.delete(creation);
  }
  const stop = () => {
    deleteOwnedIosSimNow(udid, 1500);
  };
  cancelCleanups.add(stop);
  let removing: Promise<void> | undefined;
  const remove = () =>
    (removing ??= (async () => {
      const outcome = await teardownOwnedIosSim(udid, { del: true });
      cancelCleanups.delete(stop);
      if (outcome.status === 'failed') note('build', `could not delete the simulator ${udid}: ${outcome.reason}`);
    })());
  return { udid, remove };
}

/**
 * Deletes the simulators a stopped or killed earlier build left in this build's Stim home, and forgets the ledger
 * entries of simulators already gone, so a teardown interrupted after `simctl delete` does not keep the area pinned.
 */
async function deleteLeftoverSimulators(): Promise<void> {
  const ledger = readCreatedDevices();
  if (!ledger.ios.size) return;
  let sims: IosSimRecord[];
  try {
    sims = await listAllIosSimsAsync({ includeUnavailable: true });
  } catch {
    return;
  }
  for (const { id } of findStaleLedgerEntries(ledger, sims)) await forgetCreatedDeviceAsync('ios', id);
  for (const sim of sims)
    if (ledger.ios.has(sim.udid))
      await (sim.available ? teardownOwnedIosSim(sim.udid, { del: true }) : teardownUnavailableOwnedIosSim(sim.udid));
}

/**
 * A simulator this build's Stim home owns, booted through device admission, for a plugin build's native-module roster
 * probe, which for Exact spawns on a simulator (exact2 `host/apple/build.mjs`) and with no `EXACT_SIM` takes any booted
 * one.
 */
async function probeSimulator(
  root: string,
  label: string,
  purpose = 'for the native-module roster',
): Promise<JobSimulator | string> {
  note('build', `creating a simulator ${purpose}`);
  let simulator: JobSimulator;
  try {
    simulator = await jobSimulator(label);
  } catch (error) {
    return `could not create a simulator ${purpose}: ${error instanceof Error ? error.message : String(error)}`;
  }
  const { udid, remove } = simulator;
  try {
    await withDeviceBootAdmission(
      { platform: 'ios', key: udid },
      () => bootIosSim(udid, { openViewer: false, out: (line) => note('build', line) }),
      { root, out: (line) => note('build', line) },
    );
  } catch (error) {
    await remove();
    return `could not boot a simulator ${purpose}: ${error instanceof Error ? error.message : String(error)}`;
  }
  return { udid, remove };
}

/**
 * Runs the build of the plugin the job names, installed in `job.pluginInstall`, with this machine's toolchain for its
 * pins and the client's payload. Its module loads only once the synced project holds its
 * markers outside any built-in project folder.
 */
async function compilePlugin(
  job: WorkerJob,
  plugin: NonNullable<WorkerJob['plugin']>,
  root: string,
  log: NdjsonWriter,
  time: Timer,
): Promise<Compiled> {
  if (job.platform !== 'ios')
    return { ok: false, code: 'unsupported-provider', message: `A ${plugin.id} plugin build is an iOS build.` };
  // @ref LLP 0009#plugin-builds -- the module runs in the job's operation, cancelled with the job
  return withIosOperationScope(processContext(root, cancelled.signal), async (scope) => {
    try {
      const found = workerJobPlugin(plugin, job.pluginInstall);
      if (!('plugin' in found)) return { ok: false, ...found };
      const source = await loadJobPluginIos(found.plugin, root, scope, { project: true });
      if (!('ios' in source)) return { ok: false, ...source };
      return await buildPlugin(job, plugin, source, root, log, time);
    } catch (error) {
      if (cancelled.signal.aborted || unresolvedCleanup(error)) throw error;
      return {
        ok: false,
        code: `${plugin.id}-build-failed`,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  });
}

/** An app the plugin builds next to a simulator gets one this build owns; any other runs on none. */
async function buildPlugin(
  job: WorkerJob,
  plugin: NonNullable<WorkerJob['plugin']>,
  source: IosPluginSource,
  root: string,
  log: NdjsonWriter,
  time: Timer,
): Promise<Compiled> {
  const { id, name, offload } = source;
  const refused = await offload.project(root, plugin.payload);
  if (refused) return { ok: false, ...refused };
  const missing = await offload.tools(plugin.pins, process.env);
  if (missing.length)
    return {
      ok: false,
      code: `${id}-tools`,
      message: `${name}'s toolchain is incomplete here: ${missing.map((problem) => problem.reason).join('; ')}.`,
    };
  const pinned = await offload.source(plugin.pins);
  const { sibling } = plugin.checkout;
  if (sibling && !pinned)
    return {
      ok: false,
      code: `${id}-tools`,
      message: `The app names a second checkout at ${sibling}, and the ${name} plugin gives none of this machine to place there.`,
    };
  const unplaced =
    sibling && pinned
      ? await placeSibling(job.area, root, sibling, pinned.dir, pinned.commit, {
          named: `its ${name} checkout`,
          made: `${/^[aeiou]/i.test(name) ? 'an' : 'a'} ${name} checkout`,
        })
      : null;
  if (unplaced) return { ok: false, code: `${id}-tools`, message: `${unplaced}.` };
  try {
    const dependencies = await offload.dependencies(plugin.pins);
    if (dependencies)
      await time('depsMs', () => ensureDependencies(job, realpathSync(join(job.area, 'src')), dependencies));
  } catch (error) {
    if (cancelled.signal.aborted || unresolvedCleanup(error)) throw error;
    const [message, ...lines] = (error instanceof Error ? error.message : String(error)).split('\n');
    const stdout =
      error instanceof Error && 'stdout' in error && typeof error.stdout === 'string' ? error.stdout.split('\n') : [];
    const tail = [...stdout, ...lines].filter(Boolean).slice(-5).join(' | ').slice(-1500);
    return {
      ok: false,
      code: 'deps-failed',
      message: `${name} app package install failed: ${message}${tail ? `: ${tail}` : ''}`,
    };
  }
  const env = await offload.env({
    root,
    payload: plugin.payload,
    env: process.env,
    source: pinned?.dir ?? null,
    sibling: sibling ? resolvePath(root, sibling) : null,
  });
  let probe: Awaited<ReturnType<typeof probeSimulator>> | null = null;
  let built: Awaited<ReturnType<typeof runPluginIosBuild>>;
  try {
    const job8 = job.job.slice(0, 8);
    // @ref LLP 0013#a-build-destination-the-build-creates -- a plugin probe is stim-build-<project id>-<job>
    probe = (await source.ios.simulator(root))
      ? await probeSimulator(root, `build-${id}-${job8}`, `for the ${name} build`)
      : null;
    if (typeof probe === 'string') return { ok: false, code: `${id}-simulator`, message: probe };
    note('build', `${name} ${job.configuration ?? 'Debug'} with ${source.buildTool}`);
    built = await time('buildMs', () =>
      runPluginIosBuild(source, {
        root,
        configuration: job.configuration,
        ...(job.scheme === null ? {} : { scheme: job.scheme }),
        arch: plugin.arch ?? 'all',
        simulator: probe && typeof probe !== 'string' ? probe.udid : null,
        env,
        logWriter: log,
        onHeartbeat: (line) => note('build', line),
        estimateMs: null,
        // @ref LLP 0009#repository-ownership-and-cleanup -- the compiler stays in the worker's own process group
        checkExit: true,
        signal: cancelled.signal,
        sccacheDir: job.sccacheDir,
      }),
    );
  } finally {
    if (probe && typeof probe !== 'string') await probe.remove();
  }
  if (built.ok) return { ok: true, path: built.appPath, cache: {} };
  const lines = built.diagnostics.map((each) => each.message);
  return {
    ok: false,
    code: `${id}-build-failed`,
    message: lines.join(' | ') || `The ${name} build with ${source.buildTool} failed.`,
  };
}

function workerOperation<T>(root: string, fn: (context: StimContext) => Promise<T>): Promise<T> {
  const context = processContext(root, new AbortController().signal);
  return withAmbientContext(context, () => fn(context));
}

const MAX_RELAYED_BUILD_LOG_BYTES = 32 * 1024 * 1024;

/**
 * Relays a failed native build operation's log to the client, except the worker's own placement records. Best-effort: a
 * log that is missing, unreadable or over the cap is left on the worker, so it never replaces the build's result.
 */
function relayBuildLog(file: string, log: NdjsonWriter): void {
  try {
    const size = statSync(file, { throwIfNoEntry: false })?.size;
    if (size === undefined) return;
    if (size > MAX_RELAYED_BUILD_LOG_BYTES) {
      log.write({
        src: 'build',
        level: 'warn',
        msg: `The build log on this machine is ${size} bytes; it stays at ${file}.`,
      });
      return;
    }
    for (const record of parseNdjsonText(readFileSync(file, 'utf8'))) if (record.src !== 'placement') log.write(record);
  } catch (error) {
    log.write({ src: 'build', level: 'warn', msg: `The build log at ${file} could not be relayed: ${String(error)}` });
  }
}

async function compileNativeIos(job: WorkerJob, root: string, log: NdjsonWriter, time: Timer): Promise<Compiled> {
  if (job.native?.provider !== 'xcode' || !job.optimizations)
    return { ok: false, code: 'bad-request', message: 'The native Xcode build has no compiler options.' };
  const native = job.native;
  for (const key of ['compilationCache', 'swiftCompilationCache', 'prefixMapping'] as const) {
    const value = job.optimizations[key];
    writeConfigSetting({ scope: 'workspace', projectPath: root }, `optimizations.ios.${key}`, value ?? undefined);
  }
  note('build', `native Xcode ${job.configuration ?? 'Debug'}`);
  const logFile = join(workspaceLogsDir(root), 'build-artifact-ios.ndjson');
  let succeeded = false;
  try {
    rmSync(logFile, { force: true });
    const built = await time('buildMs', () =>
      workerOperation(root, (context) =>
        buildIosOperation(context, root, {
          scheme: job.scheme ?? undefined,
          configuration: job.configuration ?? undefined,
          arch: native.arch ?? 'all',
          remoteBuild: 'local',
        }),
      ),
    );
    if (built.cacheKey !== native.cacheKey || built.cacheSkipped) {
      rmSync(dirname(built.appPath), { recursive: true, force: true });
      return {
        ok: false,
        code: 'fingerprint-mismatch',
        message: 'The worker resolved a different native artifact identity.',
      };
    }
    succeeded = true;
    return { ok: true, path: built.appPath, cache: built.compilationCache, temporary: dirname(built.appPath) };
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === COMPILATION_CACHE_CORRUPT) {
      const remedy = 'remedy' in error && typeof error.remedy === 'string' ? ` ${error.remedy}` : '';
      return { ok: false, code: COMPILATION_CACHE_CORRUPT, message: `${error.message}${remedy}` };
    }
    return { ok: false, code: 'native-build-failed', message: (error as Error).message };
  } finally {
    if (!succeeded) relayBuildLog(logFile, log);
  }
}

async function validateNativeAndroidOutputs(job: WorkerJob, root: string): Promise<void> {
  if (job.native?.provider !== 'gradle') throw new Error('A native Gradle source declaration is required.');
  try {
    const src = realpathSync(join(job.area, 'src'));
    const model = JSON.parse(
      readFileSync(
        join(workspaceGradleBuild(root), `native-apk-${encodeURIComponent(job.android?.variant ?? 'debug')}.json`),
        'utf8',
      ),
    ) as { buildDirectories?: unknown };
    const outputs = await nativeGradleOutputs(src, job.native.inputs, model.buildDirectories);
    if (!(await verifyGradleTransfer(src, job.project, job.native.inputs, job.manifest, job.native.sourceDigest)))
      throw new Error('The native source changed while the worker compiled it.');
    const directories = [
      ...outputs,
      ...gradleStateDirectories(job.project).filter((path) =>
        lstatSync(join(src, path), { throwIfNoEntry: false })?.isDirectory(),
      ),
    ];
    const receipt = join(job.area, 'gradle-outputs.json');
    const tmp = `${receipt}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ project: job.project, directories }));
    renameSync(tmp, receipt);
  } catch (error) {
    throw Object.assign(new Error((error as Error).message), { code: 'source-moved' });
  }
}

async function compileNativeAndroid(job: WorkerJob, root: string, log: NdjsonWriter, time: Timer): Promise<Compiled> {
  const options = job.android;
  if (!options) return { ok: false, code: 'bad-request', message: 'The native Gradle job has no build options.' };
  for (const key of ['compilerCache', 'pch', 'gradleBuildCache'] as const)
    writeConfigSetting({ scope: 'workspace', projectPath: root }, `optimizations.android.${key}`, options[key]);
  removeDaemonIdleOverride();
  const gradlew = join(root, process.platform === 'win32' ? 'gradlew.bat' : 'gradlew');
  const stop = () => stopGradleDaemons(gradlew, 4000);
  cancelCleanups.add(stop);
  const logFile = join(workspaceLogsDir(root), 'build-artifact-android.ndjson');
  let cacheArtifact: { identity: { hash: string; key: string }; receipt: NativeGradleArtifactReceipt } | undefined;
  note('build', `native Gradle ${options.variant ?? 'debug'}`);
  let succeeded = false;
  try {
    rmSync(logFile, { force: true });
    const built = await time('buildMs', () =>
      workerOperation(root, (context) =>
        buildAndroidOperation(
          context,
          root,
          {
            variant: options.variant ?? undefined,
            abi: (options.abi ?? 'all') as 'arm64-v8a' | 'armeabi-v7a' | 'x86' | 'x86_64' | 'all',
            remoteBuild: 'local',
          },
          {
            cachePolicy:
              job.native?.provider === 'gradle' && job.native.cache
                ? job.native.cache
                : { read: false, write: false, remote: false },
            artifactScope: {
              key:
                job.native?.provider === 'gradle'
                  ? nativeGradleWorkerScope(job.native.sourceDigest, job.native.inputs)
                  : 'null',
              validate: () => validateNativeAndroidOutputs(job, root),
              record: (identity, receipt) => {
                cacheArtifact = { identity, receipt };
              },
            },
          },
        ),
      ),
    );
    if (!built.androidPackage) {
      rmSync(dirname(built.apkPath), { recursive: true, force: true });
      return {
        ok: false,
        code: 'invalid-package',
        message: 'The native Gradle worker returned no verified APK package.',
      };
    }
    succeeded = true;
    return {
      ok: true,
      path: built.apkPath,
      temporary: dirname(built.apkPath),
      cache: built.ccache,
      androidPackage: built.androidPackage,
      ...(cacheArtifact && cacheArtifact.identity.key === built.cacheKey ? { cacheArtifact } : {}),
    };
  } catch (error) {
    return {
      ok: false,
      code:
        error instanceof Error && 'code' in error && error.code === 'source-moved'
          ? 'source-moved'
          : 'native-build-failed',
      message: (error as Error).message,
    };
  } finally {
    cancelCleanups.delete(stop);
    if (!succeeded) relayBuildLog(logFile, log);
  }
}

async function compileMacos(
  context: StimContext,
  job: WorkerJob,
  root: string,
  log: NdjsonWriter,
  time: Timer,
): Promise<Compiled> {
  const options = job.macos;
  if (!options) return { ok: false, code: 'bad-request', message: 'The job has no SwiftPM options.' };
  const src = join(job.area, 'src');
  const scratch = join(job.area, 'macos', job.project.replaceAll('/', '_') || 'root');
  let metalFailed = false;
  const run = async (args: string[], capture = false, onLine?: (line: string) => void): Promise<string> => {
    const child = spawnDeclared(context, () =>
      getExecutor().spawn('swift', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] }),
    );
    let stdout = '';
    let firstError: string | null = null;
    const tail: string[] = [];
    const write = (msg: string) => {
      const plain = stripAnsi(msg);
      onLine?.(plain);
      if (/\bCompileMetalFile\b.*\bfailed\b/.test(plain)) metalFailed = true;
      if (firstError === null && /\.swift:\d+:\d+: error:/.test(plain)) firstError = plain;
      tail.push(plain);
      if (tail.length > 3) tail.shift();
      note('build', msg);
      log.write({ src: 'build', platform: 'macos', level: 'debug', msg });
    };
    child.stdout?.on('data', (chunk: Buffer) => {
      if (capture) stdout += chunk.toString('utf8');
    });
    if (child.stdout) logLines(child.stdout, write);
    if (child.stderr) logLines(child.stderr, write);
    await new Promise<void>((done, reject) => {
      child.once('error', reject);
      child.once('close', (code) =>
        code === 0 ? done() : reject(new Error(firstError ?? (tail.join(' | ') || `swift build failed (${code})`))),
      );
    });
    return stdout.trim();
  };
  try {
    const configuration = resolveMacosConfiguration(job.configuration);
    const extras = resolveBundleExtras(src, src, options.resources, options.assetCatalog);
    const stim = job.compat ? { compat: job.compat } : job.stimBuild ? { stimBuild: job.stimBuild } : null;
    const query: BuildSwiftpmArtifactQuery | null =
      configuration === 'debug' && job.cacheArtifact && options.artifactInputs && job.expectedFingerprint && stim
        ? {
            project: job.project,
            sourceDigest: job.expectedFingerprint,
            ...stim,
            inputs: options.artifactInputs,
            build: {
              product: options.product,
              infoPlist: options.infoPlist,
              resources: options.resources ?? {},
              assetCatalog: options.assetCatalog ?? null,
            },
          }
        : null;
    const snapshot = async () =>
      query
        ? swiftpmWorkerArtifactSnapshot(root, query, await readSwiftpmWorkerToolchain(context, root), context.env)
        : null;
    let before: Awaited<ReturnType<typeof snapshot>> = null;
    try {
      before = await snapshot();
    } catch (error) {
      context.signal.throwIfAborted();
      note('build', `SwiftPM artifact inventory unavailable: ${String(error)}`);
    }
    return await time('buildMs', async () => {
      const prefixMapped = await compileSwiftpm({
        context,
        root,
        optimizations: job.optimizations,
        note: (line) => note('build', line),
        build: (cacheArgs, onLine) =>
          run(
            [
              'build',
              '-c',
              configuration,
              '--product',
              options.product,
              '--scratch-path',
              scratch,
              '--cache-path',
              job.swiftpmCache,
              ...cacheArgs,
            ],
            false,
            onLine,
          ),
      });
      const bin = await run(
        ['build', '-c', configuration, '--scratch-path', scratch, '--cache-path', job.swiftpmCache, '--show-bin-path'],
        true,
      );
      const bundle = join(job.area, 'out', job.job, `${options.product}.app`);
      await stageBundle(context, root, options.product, options.infoPlist, bin, bundle, options.bundleId, extras);
      let swiftpmArtifact: Awaited<ReturnType<typeof snapshot>> = null;
      if (before) {
        try {
          const after = await snapshot();
          if (after?.identity.hash === before.identity.hash) swiftpmArtifact = after;
          else note('build', 'SwiftPM inputs changed during the build; not retaining its artifact.');
        } catch (error) {
          context.signal.throwIfAborted();
          note('build', `SwiftPM artifact inventory skipped: ${String(error)}`);
        }
      }
      return { ok: true, path: bundle, prefixMapped, cache: {}, ...(swiftpmArtifact ? { swiftpmArtifact } : {}) };
    });
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === COMPILATION_CACHE_CORRUPT) {
      const remedy = 'remedy' in error && typeof error.remedy === 'string' ? ` ${error.remedy}` : '';
      return { ok: false, code: COMPILATION_CACHE_CORRUPT, message: `${error.message}${remedy}` };
    }
    if (metalFailed && !cancelled.signal.aborted) {
      const component = await getExecutor().runFileQuietAsync('xcodebuild', ['-showComponent', 'MetalToolchain'], {
        cwd: root,
        signal: cancelled.signal,
        timeoutMs: 10_000,
        declareFor: context,
      });
      if (component && /^\s*Status:\s*(?:uninstalled|missing)\s*$/im.test(component))
        return {
          ok: false,
          code: 'metal-toolchain-missing',
          message: 'The worker is missing the Metal Toolchain required by CompileMetalFile.',
        };
    }
    return { ok: false, code: 'swift-failed', message: (error as Error).message };
  }
}

async function compileIos(job: WorkerJob, root: string, log: NdjsonWriter, time: Timer): Promise<Compiled> {
  const runtime = job.runtime ?? '';
  const destination = await iosDestination(job, runtime);
  if ('code' in destination) return { ok: false, ...destination };
  note('build', `xcodebuild for ${runtime}`);
  let built: Awaited<ReturnType<typeof buildIos>>;
  try {
    built = await time('buildMs', () =>
      buildIos({
        root,
        iosDir: iosProjectDirSetting({ ios: { projectPath: job.iosProjectPath ?? undefined } }, root).dir,
        destination: destination.target,
        logWriter: log,
        ...(job.scheme ? { scheme: job.scheme } : {}),
        ...(job.configuration ? { configuration: job.configuration } : {}),
        ...(job.optimizations ? { optimizations: job.optimizations } : {}),
        onHeartbeat: (line) => note('build', line),
        onNote: (line) => note('build', line),
      }),
    );
  } finally {
    await destination.simulator?.remove();
  }
  if (!built.ok) {
    if (built.compilationCacheCorruption) {
      const report = await clearCorruptCompilationCache(built.compilationCacheCorruption, root);
      return { ok: false, code: report.code, message: `${report.message} ${report.remedy}` };
    }
    const first = built.diagnostics[0]?.message;
    return {
      ok: false,
      code: built.code,
      message: first ?? (built.tail.slice(-3).join(' | ') || 'xcodebuild failed.'),
    };
  }
  return { ok: true, path: built.appPath, cache: built.compilationCache };
}

/**
 * Stops the Gradle daemons of this repository's Gradle home. A daemon calls setsid, so it leaves the build's
 * process group and would outlive the job and its claim.
 */
function stopGradleDaemons(gradlew: string, timeoutMs: number): void {
  if (!existsSync(gradlew)) return;
  getExecutor().runFileQuiet(gradlew, ['--stop'], { cwd: dirname(gradlew), timeoutMs });
}

function removeDaemonIdleOverride(): void {
  const home = process.env.GRADLE_USER_HOME;
  if (!home) return;
  const file = join(home, 'gradle.properties');
  const info = lstatSync(file, { throwIfNoEntry: false });
  if (!info) return;
  if (!info.isFile()) throw new Error('The worker Gradle properties must be a regular file.');
  const before = readFileSync(file);
  const after = Buffer.from(
    before.toString('latin1').replace(/^org\.gradle\.daemon\.idletimeout=[0-9]+(?:\r?\n|$)/gm, ''),
    'latin1',
  );
  if (!before.equals(after)) writeFileSync(file, after);
}

async function compileAndroid(
  job: WorkerJob,
  root: string,
  log: NdjsonWriter,
  time: Timer,
  layout: AndroidLayout,
): Promise<Compiled> {
  const options = job.android;
  if (!options) return { ok: false, code: 'bad-request', message: 'The job has no Gradle options.' };
  const onNote = (line: string) => note('build', line);
  const stop = () => stopGradleDaemons(gradlewPath(layout), 4000);
  cancelCleanups.add(stop);
  note(
    'build',
    `gradle ${layout.custom ? `${layout.module}:` : ''}${assembleTaskFor(options.variant)} for ${options.abi ?? 'every ABI'}`,
  );
  try {
    const built = await time('buildMs', () =>
      buildAndroid(
        { root, logWriter: log, variant: options.variant, abi: options.abi, layout },
        {
          buildCache: options.gradleBuildCache,
          pch: options.pch,
          compilerCacheDisabled: options.compilerCache === 'none',
          workerRelease: isReleaseVariant(options.variant),
          ccache: options.compilerCache === 'ccache' ? resolveCcache({ root, layout, onNote }) : null,
          onHeartbeat: onNote,
          onNote,
        },
      ),
    );
    if (!built.ok) {
      const first = built.diagnostics[0]?.message;
      return { ok: false, code: built.code, message: first ?? (built.lastLines.slice(-3).join(' | ') || built.reason) };
    }
    const androidPackage = built.androidPackage ?? apkPackage(await dumpApkManifest(built.apkPath));
    return {
      ok: true,
      path: built.apkPath,
      cache: built.ccache ?? CCACHE_UNAVAILABLE,
      ...(androidPackage ? { androidPackage } : {}),
    };
  } finally {
    cancelCleanups.delete(stop);
  }
}

/** What the job host hands a test run's worker on stdin: the synced checkout, the run, and the host's sizing inputs. */
interface TestWorkerJob extends Pick<WorkerJob, 'area' | 'blobs' | 'manifest' | 'sccacheDir'> {
  dir: string;
  argv: string[];
  script: string | null;
  manager: PackageManager;
  extra: string[];
  kind?: string;
  slot?: 'build';
  cores: number;
  slots: number;
  fixed: number;
}

const testFailure = (code: string, message: string) => ({ ok: false, code, message });

const workerFindExecutable = (file: string, dir: string) =>
  getExecutor().findExecutable(file, { env: process.env, cwd: dir });

/** Runs `argv` in this worker's process group, relays its output, and resolves its exit; `started` is noted once it runs. */
async function relayCommand(
  argv: readonly string[],
  root: string,
  env: NodeJS.ProcessEnv,
  started: string,
): Promise<Record<string, unknown>> {
  const [file = '', ...args] = argv;
  const child = getExecutor().spawn(file, args, {
    cwd: root,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.once('spawn', () => note('test', started));
  const closed = new Promise((resolve) => child.once('close', resolve));
  const relay = (stream: 'stdout' | 'stderr') => (chunk: Buffer) =>
    emit({ type: 'output', stream, data: chunk.toString('base64') });
  child.stdout?.on('data', relay('stdout'));
  child.stderr?.on('data', relay('stderr'));
  const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null } | Error>((resolve) => {
    child.once('error', resolve);
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  if (exit instanceof Error) return testFailure('spawn-failed', `${basename(file)} could not start: ${exit.message}`);
  await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, groupExitBudgetMs()).unref())]);
  return { ok: true, ...exit };
}

/**
 * Mirrors the checkout, installs its dependencies, sizes the runner to this machine as `stim test` does, and runs the
 * command in this worker's process group. Its output goes out as `output` lines, its exit as the result.
 */
async function runTestJob(job: TestWorkerJob): Promise<Record<string, unknown>> {
  const checkout = join(job.area, 'src');
  if (process.platform === 'win32') ensureCheckout(job.area, checkout, { project: job.dir });
  const prepared = await prepareMirror({ ...job, project: job.dir }, checkout, true);
  if (prepared.problem) return testFailure(prepared.problem.code, prepared.problem.message);
  const { src, realSrc, realRoot: root, mirrored } = prepared;
  note('sync', `${job.manifest.length} files, ${mirrored.written} written, ${mirrored.removed} removed`);
  const node = withProjectNode(root, process.env, { top: realSrc });
  if (node.pinned) process.env.PATH = node.env.PATH;
  note(
    'deps',
    node.pinned ? projectNodeLine(node.pinned) : `Node ${pathNodeVersion(process.env) ?? 'unknown'} on PATH`,
  );
  try {
    await ensureDependencies({ area: job.area, project: job.dir, manifest: job.manifest }, src);
  } catch (error) {
    return testFailure(
      'deps-failed',
      [error instanceof Error ? error.message : String(error), unmetNodePin(root, process.env, { top: realSrc })]
        .filter(Boolean)
        .join(' '),
    );
  }
  if (job.slot === 'build') {
    const cargo = cargoBuildJobs(process.env, root, job.slots);
    // @ref LLP 0014#a-build-on-another-machine -- a nested stim build sees this home's slots, not the machine's
    const slot = tryAcquireBuildSlot({ max: 1, root });
    const env = {
      ...process.env,
      ...(cargo ? { CARGO_BUILD_JOBS: String(cargo.jobs) } : {}),
      ...(slot ? { STIM_BUILD_RUN: slotRunMarker(slot) } : {}),
    };
    const started = cargo ? `with CARGO_BUILD_JOBS=${cargo.jobs} (${cargo.basis})` : 'with its own job count';
    const run = (childEnv: NodeJS.ProcessEnv) => relayCommand(job.argv, root, childEnv, started);
    try {
      return await (allowsBuildSccache(job.argv)
        ? withSccache(root, env, run, { cacheDir: job.sccacheDir })
        : run(env));
    } finally {
      releaseBuildSlot(slot);
    }
  }
  const load1 = Math.round((loadavg()[0] ?? 0) * 10) / 10;
  const workers = testWorkerCount({ cores: job.cores, slots: job.slots, load1, fixed: job.fixed });
  // Keep the client's runner when extra runner-specific arguments were passed (e.g. `stim test rust -- --doc`).
  const argv =
    job.kind === 'rust' && job.extra.length === 0 ? rustCommandFor(root, workerFindExecutable, realSrc) : job.argv;
  const plan = planTestRun({
    argv,
    workers,
    script: job.script,
    manager: job.manager,
    extra: job.extra,
    configured: configuredWorkers(root),
    scripts: packageScripts(root),
    vitestVersion: vitestVersionFor(argv, root, (file) => workerFindExecutable(file, root)),
    nodeOptions: process.env.NODE_OPTIONS,
    cwd: root,
    env: process.env,
  });
  const basis = `${job.cores} cores, ${job.slots} test slot${job.slots === 1 ? '' : 's'}, load ${load1}`;
  const workerNote = plan.applied
    ? `${workers} workers (${job.fixed ? 'set by concurrency.testWorkers' : basis}) through ${plan.applied}`
    : `no worker count passed: ${plan.skipped}`;
  const run = (env: NodeJS.ProcessEnv) => relayCommand(plan.argv, root, env, workerNote);
  const env = { ...process.env, ...plan.env };
  return allowsTestSccache(plan.argv) ? withSccache(root, env, run, { cacheDir: job.sccacheDir }) : run(env);
}

/**
 * Runs one mode of the offload worker, the child an offload job starts for each build, test run, offer probe and
 * artifact query: `offer [ruby]`, `offer-native-xcode`, `offer-native-gradle`, `native-gradle-artifact`,
 * `swiftpm-artifact`, `build` or `test`, each reading its input from stdin and writing JSON lines to stdout.
 */
export async function runOffloadWorker(mode: string | undefined, arg?: string): Promise<void> {
  cancelled = new AbortController();
  resultWritten = false;
  const stopWatching = mode === 'build' ? cancelOnSigterm() : null;
  try {
    await workerMode(mode, arg);
  } catch (error) {
    emitResult({
      ok: false,
      code: 'worker-crashed',
      message: String((error as Error)?.message ?? error),
      fingerprintSettled: false,
    });
  }
  if (cancelled.signal.aborted) await new Promise<never>(() => {});
  stopWatching?.();
}

async function workerMode(mode: string | undefined, arg?: string): Promise<void> {
  if (mode === 'offer') return emit(workerToolchain(arg ?? null));
  if (mode === 'offer-native-xcode') return emit(workerToolchain(null, 'xcode'));
  if (mode === 'offer-native-gradle') return emit(workerToolchain(null, 'gradle'));
  if (mode === 'native-gradle-artifact') {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    const input: {
      root: string;
      receipt: NativeGradleArtifactReceipt;
      sourceDigest: string;
      inputs: GradleOffloadInputs;
      android: BuildAndroidOptions;
      jdk?: string;
    } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!/^[a-f0-9]{64}$/.test(input.sourceDigest)) throw new Error('The completed transfer identity is invalid.');
    gradleOffloadInputs(input.inputs);
    if (input.jdk && useJdkMajor(input.jdk)) return emit({ identity: null });
    if (input.android) {
      const { android, receipt } = input;
      if (
        (android.variant !== null && android.variant !== receipt.build.variant) ||
        (android.abi === 'all' ? null : android.abi) !== receipt.abi ||
        android.compilerCache !== receipt.build.compilerCache ||
        android.gradleBuildCache !== receipt.build.gradleBuildCache ||
        android.pch !== receipt.build.pch ||
        receipt.build.cas !== null
      )
        throw new Error('The completed Gradle build choices do not match this artifact request.');
    }
    const snapshot = await workerOperation(input.root, (context) =>
      nativeGradleArtifactSnapshotFromReceipt(input.root, input.receipt, context.env, context.signal),
    );
    return emit({
      identity: nativeGradleWorkerArtifactIdentity(
        snapshot.hash,
        nativeGradleWorkerScope(input.sourceDigest, input.inputs),
        input.receipt.build.variant ?? 'debug',
        input.receipt.abi,
      ),
    });
  }
  if (mode === 'swiftpm-artifact') {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    const input: { root: string; query: BuildSwiftpmArtifactQuery; receipt: SwiftpmArtifactReceipt } = JSON.parse(
      Buffer.concat(chunks).toString('utf8'),
    );
    const checkout = existsSync(input.root);
    if (!checkout && input.receipt.checkoutRequired !== false) return emit({ identity: null });
    const identity = await workerOperation(input.root, async (context) =>
      swiftpmArtifactFromReceipt(
        input.root,
        input.query,
        input.receipt,
        await readSwiftpmWorkerToolchain(context, checkout ? input.root : process.cwd()),
        context.env,
      ),
    );
    return emit({ identity });
  }
  if (mode === 'test') {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    const job: TestWorkerJob = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return emitResult(await runTestJob(job));
  }
  if (mode === 'build') {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    const job = JSON.parse(Buffer.concat(chunks).toString('utf8')) as WorkerJob;
    if (job.platform === 'android' && job.jdk) {
      const unavailable = useJdkMajor(job.jdk);
      if (unavailable)
        return emitResult({
          ok: false,
          code: 'build-refused',
          message: unavailable,
          fingerprintSettled: true,
        });
    }
    const originalEnv = { ...process.env };
    useParentFingerprintOwnership(job.fingerprintTemp);
    try {
      return emitResult({ ...(await build(job)), fingerprintSettled: true });
    } finally {
      for (const name of Object.keys(process.env)) if (!Object.hasOwn(originalEnv, name)) delete process.env[name];
      Object.assign(process.env, originalEnv);
    }
  }
  process.stderr.write(
    'usage: stim __job offload-worker offer | offer-native-xcode | offer-native-gradle | native-gradle-artifact | swiftpm-artifact | build | test < job.json\n',
  );
  process.exitCode = 2;
}
