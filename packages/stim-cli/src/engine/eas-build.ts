import type { ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { getExecutor } from '../exec.ts';
import type { StimContext } from '@stim-cli/core';
import { remoteCliInvocation } from './node-cli.ts';
import { claimFailure } from '../ownership-claim.ts';
import { acquireBuildLock, releaseBuildLock, waitForBuild } from './build-lock.ts';
import { checkEasAuth, resolveEasCliBin, type EasAuthResult } from './remote-cache.ts';
import { cancellableSleep, throwIfCancelled } from '../cancellation.ts';
import { isTermination, operationState, withDrainingCancellation } from './operation-state.ts';
import {
  easBuildLedgerFile,
  easMachineStateRoot,
  placementWord,
  readEasBuildLedger,
  type EasBuildClaim,
} from '@stim-cli/core/state';
import { captureProcessToken, inspectProcessIdentity } from '@stim-cli/core/process-identity';
import { changeEasBuildLedger } from './eas-build-ledger.ts';
import { childEnvironment, killOnAbort } from '../workspace/git-read.ts';
import { gitQuietAsync } from '../workspace/git.ts';
import { easCliSupport, easCliUpgradeRemedy } from './eas-simulator.ts';

type Platform = 'ios' | 'android';
type JsonObject = Record<string, unknown>;

export const MIN_EAS_CLI_BUILD_DOWNLOAD_VERSION: string = '18.9.0';

interface Refusal {
  code: string;
  message: string;
  remedy: string;
}

export type EasBuildResult =
  | ({ ok: false } & Refusal)
  | { ok: true; path: string; fingerprint: string; cacheKey: string; cacheHit: 'remote' };

export function isEasBuildFailure(result: EasBuildResult | null): result is { ok: false } & Refusal {
  return result?.ok === false;
}

function easOptionRefusal({
  profile,
  isExpo,
  buildSelector,
  buildCache,
}: {
  profile?: string;
  isExpo: boolean;
  buildSelector?: string;
  buildCache?: boolean;
}): Refusal | null {
  if (profile === undefined) return null;
  if (profile.trim() && isExpo && buildSelector === undefined && buildCache !== false) return null;
  return {
    code: 'STIM_BAD_ARG',
    message: '--eas-profile requires an Expo project and a non-empty development profile.',
    remedy: 'Use --eas-profile <name> without --scheme, --configuration, --variant, or --no-build-cache.',
  };
}

function object(value: unknown): JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as JsonObject) : {};
}

function shellArg(value: string): string {
  return /^[a-zA-Z0-9_.-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

export function easDeviceBuildRemedy(profile: string): string {
  return `If the device is not registered, run npx eas-cli device:create. With approval for cloud build costs and signing changes, run npx eas-cli build --platform ios --profile ${shellArg(profile)} to produce a build with a valid profile for this device, then retry the same Stim command.`;
}

class EasFailure extends Error {
  readonly code: string;
  readonly remedy: string;

  constructor(code: string, message: string, remedy: string) {
    super(message);
    this.code = code;
    this.remedy = remedy;
  }
}

function selectEasBuild(
  builds: unknown,
  {
    platform,
    profile,
    fingerprint,
    projectId,
    physical = false,
  }: { platform: Platform; profile: string; fingerprint: string; projectId: string; physical?: boolean },
): string | null {
  if (!Array.isArray(builds)) throw new Error('EAS build:list did not return an array.');
  for (const value of builds) {
    const build = object(value);
    if (
      typeof build.id === 'string' &&
      build.id.length > 0 &&
      build.status === 'FINISHED' &&
      build.platform === platform.toUpperCase() &&
      build.buildProfile === profile &&
      object(build.fingerprint).hash === fingerprint &&
      (object(build.app).id ?? object(build.project).id) === projectId &&
      (platform !== 'ios' || build.isForIosSimulator === !physical) &&
      build.distribution === 'INTERNAL' &&
      typeof object(build.artifacts).applicationArchiveUrl === 'string'
    )
      return build.id;
  }
  return null;
}

interface EasLookupArgs {
  context?: StimContext;
  root: string;
  platform: Platform;
  profile?: string;
  isExpo?: boolean;
  physical?: boolean;
  selectors?: (string | null | undefined)[];
  buildCache?: boolean;
  note: (line: string) => void;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  readEasCliVersion?: (easBin: string, root: string) => string | null | Promise<string | null>;
}

interface EasLookup {
  fingerprint: string;
  projectId: string;
  buildId: string | null;
  cacheKey: string | null;
  missing: Refusal;
  /** The profile sets autoIncrement, so starting a build with it can edit project files. */
  autoIncrement: boolean;
  run: (args: string[], timeoutMs?: number, nonInteractive?: boolean) => Promise<unknown>;
  /** Runs without the run's signal and in its own process group, for a call that must still reach EAS after a cancel. */
  runDetached: (args: string[], timeoutMs?: number, onSpawn?: (child: ChildProcess) => void) => Promise<string>;
}

async function lookUpEasBuild({
  context,
  root,
  platform,
  profile,
  note,
  physical = false,
  env,
  signal,
  readEasCliVersion,
}: EasLookupArgs & { profile: string }): Promise<EasLookup> {
  throwIfCancelled(signal, 'EAS development build');
  const retry = 'the same Stim command';
  const buildCommand = `npx eas-cli build --platform ${platform} --profile ${shellArg(profile)}`;
  const cli = resolveEasCliBin(root);
  if (!cli)
    throw new EasFailure(
      'STIM_EAS_UNAVAILABLE',
      'EAS CLI is not installed.',
      'Install eas-cli, run eas login, then retry.',
    );
  let profileEnv: Record<string, string> = {};
  const command = async (
    args: string[],
    timeoutMs = 120_000,
    detached = false,
    onSpawn?: (child: ChildProcess) => void,
  ): Promise<string> => {
    if (!detached) throwIfCancelled(signal, 'EAS development build');
    try {
      const environment = env ? childEnvironment({ ...env, ...profileEnv }) : { env: profileEnv, omitEnv: [] };
      const invocation = remoteCliInvocation(cli.file, args, 'eas-cli');
      const output = await getExecutor().runFileAsync(invocation.file, invocation.args, {
        cwd: root,
        timeoutMs,
        ...environment,
        omitEnv: [
          ...environment.omitEnv,
          ...(args[0] === '--version' ? ['AGENT_DEVICE_DAEMON_BASE_URL', 'AGENT_DEVICE_DAEMON_AUTH_TOKEN'] : []),
        ],
        ...(detached
          ? { ownProcessGroup: true, ...(onSpawn ? { onSpawn } : {}) }
          : { onSpawn: killOnAbort(signal), declareFor: context }),
      });
      if (!detached) throwIfCancelled(signal, 'EAS development build');
      return output;
    } catch (error) {
      if (!detached) throwIfCancelled(signal, 'EAS development build');
      throw error;
    }
  };
  let version: string | null;
  try {
    version = readEasCliVersion ? await readEasCliVersion(cli.file, root) : await command(['--version'], 30_000);
  } catch {
    throwIfCancelled(signal, 'EAS development build');
    version = null;
  }
  throwIfCancelled(signal, 'EAS development build');
  const easCli = easCliSupport(version, MIN_EAS_CLI_BUILD_DOWNLOAD_VERSION);
  if (!easCli.supported)
    throw new EasFailure(
      'STIM_EAS_UNAVAILABLE',
      easCli.version
        ? `eas-cli ${easCli.version} (${cli.file}) cannot download a build by ID; Stim needs eas-cli ${MIN_EAS_CLI_BUILD_DOWNLOAD_VERSION} or later to download EAS builds.`
        : `Could not read an eas-cli version from \`${cli.file} --version\`; Stim needs eas-cli ${MIN_EAS_CLI_BUILD_DOWNLOAD_VERSION} or later to download EAS builds.`,
      `${easCliUpgradeRemedy(MIN_EAS_CLI_BUILD_DOWNLOAD_VERSION)}, then retry ${retry}.`,
    );
  const run = async (args: string[], timeoutMs = 120_000, nonInteractive = true): Promise<unknown> => {
    try {
      return JSON.parse(
        await command([...args, '--json', ...(nonInteractive ? ['--non-interactive'] : [])], timeoutMs),
      );
    } catch {
      throwIfCancelled(signal, 'EAS development build');
      throw new EasFailure(
        'STIM_EAS_UNAVAILABLE',
        `EAS ${args[0]} failed or returned invalid JSON.`,
        `Run npx eas-cli ${args.map(shellArg).join(' ')} to inspect the error, then retry ${retry}.`,
      );
    }
  };
  note(`eas   resolving profile ${profile}`);
  const config = object(await run(['config', '--platform', platform, '--profile', profile]));
  const buildProfile = object(config.buildProfile);
  // EAS build:list treats --build-profile only as a filter; project context uses the process environment.
  profileEnv = object(buildProfile.env) as Record<string, string>;
  const appConfig = object(config.appConfig);
  const projectId = object(object(appConfig.extra).eas).projectId;
  if (
    buildProfile.developmentClient !== true ||
    buildProfile.distribution !== 'internal' ||
    (platform === 'ios' && (buildProfile.simulator === true) !== !physical)
  ) {
    throw new EasFailure(
      'STIM_BAD_ARG',
      `EAS profile ${profile} is not an internal development build for this ${platform} target.`,
      `Set developmentClient: true and distribution: internal${platform === 'ios' ? `, with ios.simulator: ${!physical}` : ''} in that eas.json profile.`,
    );
  }
  if (typeof projectId !== 'string' || !projectId) {
    throw new EasFailure(
      'STIM_BAD_ARG',
      'The Expo app is not linked to an EAS project.',
      'Link the intended EAS project with eas init, then retry.',
    );
  }
  if (
    platform === 'ios'
      ? buildProfile.buildConfiguration !== undefined && buildProfile.buildConfiguration !== 'Debug'
      : buildProfile.gradleCommand !== undefined &&
        (typeof buildProfile.gradleCommand !== 'string' || !/^:app:assemble\w*Debug$/.test(buildProfile.gradleCommand))
  ) {
    throw new EasFailure(
      'STIM_BAD_ARG',
      `EAS profile ${profile} overrides the development build configuration.`,
      'Use ios.buildConfiguration: Debug or an android.gradleCommand that assembles a single Debug APK, or remove the override.',
    );
  }
  note(`eas   fingerprinting ${platform} with profile ${profile}`);
  const fingerprint = object(
    await run(['fingerprint:generate', '--platform', platform, '--build-profile', profile]),
  ).hash;
  if (typeof fingerprint !== 'string' || !/^[a-f0-9]{40,64}$/.test(fingerprint)) {
    throw new EasFailure(
      'STIM_EAS_UNAVAILABLE',
      'EAS returned no valid native fingerprint.',
      `Run npx eas-cli fingerprint:generate --platform ${platform} --build-profile ${shellArg(profile)} to inspect the result.`,
    );
  }
  note(`eas   looking for ${fingerprint.slice(0, 8)}`);
  const builds = await run([
    'build:list',
    '--platform',
    platform,
    '--build-profile',
    profile,
    '--fingerprint-hash',
    fingerprint,
    '--status',
    'finished',
    ...(platform === 'ios' && !physical ? ['--simulator'] : ['--distribution', 'internal']),
    '--limit',
    '1',
  ]);
  const buildId = selectEasBuild(builds, {
    platform,
    profile,
    fingerprint,
    projectId,
    physical,
  });
  const missing = {
    code: 'STIM_EAS_BUILD_MISSING',
    message: `No compatible EAS ${platform} build exists for profile ${profile} and fingerprint ${fingerprint}.`,
    remedy: `A cloud build may incur charges. With approval to run it, use ${buildCommand}, then retry ${retry}.`,
  };
  const cacheKey = buildId ? easCacheKey(projectId, buildId, physical && platform === 'ios') : null;
  return {
    fingerprint,
    projectId,
    buildId,
    cacheKey,
    missing,
    autoIncrement: buildProfile.autoIncrement !== undefined && buildProfile.autoIncrement !== false,
    run,
    runDetached: async (args, timeoutMs = 60_000, onSpawn) => {
      return command([...args, '--non-interactive'], timeoutMs, true, onSpawn);
    },
  };
}

function easCacheKey(projectId: string, buildId: string, device: boolean): string {
  return `eas-${createHash('sha256').update(JSON.stringify({ projectId, buildId })).digest('hex')}-debug-${device ? 'device' : 'sim'}`;
}

function easFailure(error: unknown, retry: string): { ok: false } & Refusal {
  const claim = claimFailure(error, null);
  if (claim)
    return {
      ok: false,
      code: claim.code,
      message: claim.message,
      remedy: claim.remedy,
    };
  if (error instanceof EasFailure)
    return {
      ok: false,
      code: error.code,
      message: error.message,
      remedy: error.remedy,
    };
  return {
    ok: false,
    code: 'STIM_EAS_UNAVAILABLE',
    message: `Could not resolve the EAS development build: ${(error as Error).message}`,
    remedy: `Retry ${retry}. No cloud build was started.`,
  };
}

export type EasBuildPlan =
  | ({ ok: false } & Refusal)
  | {
      ok: true;
      fingerprint: string;
      cacheKey: string | null;
      buildId: string | null;
      missing: Refusal | null;
    };

/** Looks up the EAS build `--eas-profile` would download, without downloading it or taking a claim. */
export async function planEasDevelopmentBuild(args: EasLookupArgs & { profile: string }): Promise<EasBuildPlan> {
  const refusal = easOptionRefusal({
    profile: args.profile,
    isExpo: args.isExpo ?? true,
    buildSelector: (args.selectors ?? []).find((value) => value != null) ?? undefined,
    buildCache: args.buildCache,
  });
  if (refusal) return { ok: false, ...refusal };
  try {
    const found = await lookUpEasBuild(args);
    return {
      ok: true,
      fingerprint: found.fingerprint,
      cacheKey: found.cacheKey,
      buildId: found.buildId,
      missing: found.buildId ? null : found.missing,
    };
  } catch (error) {
    throwIfCancelled(args.signal, 'EAS development build');
    return easFailure(error, 'the same Stim command');
  }
}

async function downloadEasBuild(
  { platform, note }: Pick<EasLookupArgs, 'platform' | 'note'>,
  lock: ReturnType<typeof acquireBuildLock>,
  buildId: string,
  run: EasLookup['run'],
): Promise<string> {
  if (!lock.acquired) {
    throw new EasFailure(
      'STIM_EAS_UNAVAILABLE',
      `Another run holds the EAS artifact claim at ${lock.path}.`,
      'Wait for that run to finish, then retry the same Stim command.',
    );
  }
  note(`eas   resolving artifact for build ${buildId}`);
  const result = object(await run(['build:download', '--build-id', buildId], 10 * 60_000));
  if (typeof result.path !== 'string' || !existsSync(result.path))
    throw new Error('EAS returned no downloaded artifact.');
  const path = realpathSync(result.path);
  if (
    platform === 'ios'
      ? !path.endsWith('.app') || !statSync(path).isDirectory()
      : !path.endsWith('.apk') || !statSync(path).isFile()
  ) {
    throw new Error('EAS returned an unexpected artifact path or type.');
  }
  return path;
}

export async function resolveEasDevelopmentBuild(args: EasLookupArgs): Promise<EasBuildResult | null> {
  const { root, platform, profile, isExpo = true, selectors = [], buildCache } = args;
  if (profile === undefined) return null;
  const refusal = easOptionRefusal({
    profile,
    isExpo,
    buildSelector: selectors.find((value) => value != null) ?? undefined,
    buildCache,
  });
  if (refusal) return { ok: false, ...refusal };
  const retry = 'the same Stim command';
  let lock: ReturnType<typeof acquireBuildLock> | null = null;
  try {
    const { fingerprint, buildId, cacheKey, missing, run } = await lookUpEasBuild({ ...args, profile });
    if (!buildId || !cacheKey) throw new EasFailure(missing.code, missing.message, missing.remedy);
    lock = acquireBuildLock({ platform, key: cacheKey, root });
    const path = await downloadEasBuild({ ...args, platform }, lock, buildId, run);
    args.note(`eas   artifact ready ${fingerprint.slice(0, 8)}`);
    return { ok: true, path, fingerprint, cacheKey, cacheHit: 'remote' };
  } catch (error) {
    throwIfCancelled(args.signal, 'EAS development build');
    return easFailure(error, retry);
  } finally {
    releaseBuildLock(lock);
  }
}

/**
 * The eas.json profile a cache-missed build of this run builds with on EAS Build when no build slot is free here and no
 * remote machine takes it (remote.easBuildFallback), or null when the run waits for a slot as before: the setting is
 * unset, --eas-profile already names a build, the placement is not auto, the project is not an Expo app an EAS profile
 * builds, or the build is a release, a physical device or a --scheme, --configuration, --variant or --no-build-cache
 * selection that an EAS development profile cannot reproduce.
 */
export function easBuildFallbackProfile({
  profile,
  buildMachine,
  easProfile,
  eas,
  isExpo,
  release,
  physical,
  selectors,
  configuration = null,
  buildCache,
}: {
  profile: string | null;
  buildMachine: string;
  easProfile?: string;
  eas: boolean;
  isExpo: boolean;
  release: boolean;
  physical: boolean;
  selectors: (string | null | undefined)[];
  /** The iOS configuration the run builds; anything but Debug is a selection. */
  configuration?: string | null;
  buildCache?: boolean;
}): string | null {
  const name = profile?.trim();
  if (!name || easProfile !== undefined || placementWord(buildMachine) !== 'auto') return null;
  if (!eas || !isExpo || release || physical) return null;
  if (selectors.some((value) => value != null) || buildCache === false) return null;
  return configuration === null || configuration === 'Debug' ? name : null;
}

export type EasFallbackBuild =
  | ({ ok: false } & Refusal)
  | { ok: true; path: string; fingerprint: string; cacheKey: string; buildId: string; started: boolean };

/**
 * The first native project marker eas build could treat as a bare project and rewrite: eas-cli syncs expo-updates
 * config into a native project when any marker of its platform is not ignored (eas-cli project/workflow
 * resolveWorkflowAsync). With a .easignore it decides with the ignore package's matcher, which Git cannot reproduce
 * (eas-cli vcs/clients/git isFileIgnoredAsync), so any present marker counts as not ignored.
 */
async function syncedNativeProject(root: string, platform: Platform): Promise<{ file: string; rules: string } | null> {
  const dir = join(root, platform);
  if (!existsSync(dir)) return null;
  try {
    if (!('expo-updates' in object(object(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))).dependencies)))
      return null;
  } catch {
    return null;
  }
  const markers = (
    platform === 'android'
      ? ['app/build.gradle', 'app/build.gradle.kts', 'app/src/main/AndroidManifest.xml'].map(
          (file) => `android/${file}`,
        )
      : readdirSync(dir)
          .filter((name) => name.endsWith('.xcodeproj'))
          .map((name) => `ios/${name}/project.pbxproj`)
  ).filter((file) => existsSync(join(root, file)));
  const top = (await gitQuietAsync(root, ['rev-parse', '--show-toplevel']))?.trim();
  const easignore = [root, top].some((base) => base && existsSync(join(base, '.easignore')));
  for (const file of markers) {
    if (easignore) return { file, rules: '.easignore' };
    if ((await gitQuietAsync(root, ['check-ignore', '-q', file])) === null) return { file, rules: 'Git' };
  }
  return null;
}

const EAS_BUILD_POLL_MS = 30_000;
const EAS_BUILD_VIEW_FAILURES = 3;
const EAS_BUILD_START_TIMEOUT_MS = 15 * 60_000;

async function waitForEasBuild(
  found: EasLookup,
  id: string,
  { note, signal, sleep }: { note: (line: string) => void; signal?: AbortSignal; sleep: (ms: number) => Promise<void> },
): Promise<{ status: 'FINISHED' | 'ERRORED' | 'CANCELED'; error: string | null }> {
  let last: unknown = null;
  let failures = 0;
  for (;;) {
    await sleep(EAS_BUILD_POLL_MS);
    throwIfCancelled(signal, 'EAS build');
    let view: JsonObject;
    try {
      view = object(await found.run(['build:view', id], 60_000, false));
      failures = 0;
    } catch (error) {
      throwIfCancelled(signal, 'EAS build');
      if (++failures >= EAS_BUILD_VIEW_FAILURES) throw error;
      continue;
    }
    const status = view.status;
    if (status === 'FINISHED' || status === 'ERRORED' || status === 'CANCELED') {
      const error = object(view.error);
      const detail = [error.errorCode, error.message]
        .filter((part) => typeof part === 'string' && part)
        .join(': ')
        .replace(/\s+/g, ' ')
        .trim();
      return { status, error: detail || null };
    }
    if (status !== last) note(`eas   build ${id} ${String(status).toLowerCase().replaceAll('_', ' ')}`);
    last = status;
  }
}

const EAS_RUNNING = ['new', 'in-queue', 'in-progress'];
const EAS_LIST_LIMIT = 50;

const ended = (pid: number, processToken: string) => {
  const status = inspectProcessIdentity({ pid, processToken });
  return status === 'gone' || status === 'different';
};

/**
 * Cancels the EAS builds of this EAS project and platform that a fallback run started and left unsettled when it ended,
 * as after a crash or a SIGKILL, from any checkout of the project. An entry with a build ID is cancelled when EAS still
 * runs it, then dropped; a failed cancel prints the command to run. An entry whose `eas build` is still running is kept
 * for a later run. Otherwise its build is looked up by the entry key in the EAS build message among the running builds,
 * listed once per sweep after every submit's state is read, cancelled when found, and the entry dropped when it was found
 * or the complete list lacks it. A failure leaves the entry for a later run.
 */
async function cancelOrphanedEasBuilds(
  found: EasLookup,
  {
    platform,
    ledgerRoot,
    note,
    signal,
  }: { platform: Platform; ledgerRoot: string; note: (line: string) => void; signal: AbortSignal | undefined },
): Promise<void> {
  const orphans = [...readEasBuildLedger(ledgerRoot).claims.values()].filter(
    (claim) =>
      claim.easProjectId === found.projectId && claim.platform === platform && ended(claim.ownerPid, claim.ownerToken),
  );
  const submitted = new Set(
    orphans
      .filter(
        (claim) =>
          !claim.buildId &&
          (claim.submitPid === null || claim.submitToken === null || ended(claim.submitPid, claim.submitToken)),
      )
      .map((claim) => claim.key),
  );
  const drop = (key: string) => changeEasBuildLedger(ledgerRoot, (claims) => claims.delete(key));
  const cancel = async (id: string) => {
    note(`eas   cancelling EAS build ${id}, which a Stim run that has ended started`);
    await found.runDetached(['build:cancel', id]);
  };
  let running: { builds: JsonObject[]; complete: boolean } | 'failed' | null = null;
  for (const claim of orphans) {
    try {
      const id = claim.buildId;
      if (id) {
        try {
          const view = object(await found.run(['build:view', id], 60_000, false));
          if (EAS_RUNNING.includes(String(view.status).toLowerCase().replaceAll('_', '-'))) await cancel(id);
        } catch {
          throwIfCancelled(signal, 'EAS build');
          note(
            `eas   could not cancel EAS build ${id}, which a Stim run that has ended started; run npx eas-cli build:cancel ${id} if it still runs`,
          );
        }
        await drop(claim.key);
        continue;
      }
      if (!submitted.has(claim.key)) {
        note(
          `eas   eas build ${claim.submitPid} of a Stim run that has ended is still running; a later EAS Build fallback run cancels the build it starts`,
        );
        continue;
      }
      if (running === null) {
        running = 'failed';
        const builds: JsonObject[] = [];
        let complete = true;
        for (const status of EAS_RUNNING) {
          const list = await found.run([
            'build:list',
            '--platform',
            platform,
            '--status',
            status,
            '--limit',
            String(EAS_LIST_LIMIT),
          ]);
          if (!Array.isArray(list)) throw new Error(`eas build:list --status ${status} printed no list`);
          complete &&= list.length < EAS_LIST_LIMIT;
          builds.push(...list.map(object));
        }
        running = { builds, complete };
      }
      if (running === 'failed') continue;
      const matches = running.builds.filter((build) => String(build.message).includes(`(${claim.key})`));
      for (const build of matches) await cancel(String(build.id));
      if (matches.length > 0 || running.complete) await drop(claim.key);
    } catch {
      throwIfCancelled(signal, 'EAS build');
      note(`eas   could not settle EAS build entry ${claim.key} that a stopped run left; a later fallback run retries`);
    }
  }
}

/**
 * Builds this run's app on EAS Build with `profile` because no build slot is free here: it downloads a finished build of
 * the same EAS fingerprint when EAS has one, else starts a billed build, waits for it and downloads it. A build it
 * started is cancelled when the run is interrupted or terminated, or when Stim stops waiting on it. A profile with
 * autoIncrement never starts a build. Two runs with different Stim cache keys but the same EAS fingerprint that fall back
 * at once can each start a build; the Stim single-flight lock only joins runs with the same key. A run that reaches a
 * finished build another run is downloading waits for that download, then downloads it too.
 */
export async function buildOnEas(
  args: EasLookupArgs & {
    profile: string;
    auth?: () => Promise<EasAuthResult>;
    sleep?: (ms: number) => Promise<void>;
    easLedgerRoot?: string;
  },
): Promise<EasFallbackBuild> {
  const { root, platform, profile, note } = args;
  const signal = args.context
    ? AbortSignal.any(args.signal ? [args.signal, args.context.signal] : [args.context.signal])
    : args.signal;
  let lock: ReturnType<typeof acquireBuildLock> | null = null;
  let found: EasLookup | null = null;
  let pending: string | null = null;
  let submitting = false;
  let claimKey: string | null = null;
  const ledgerRoot = args.easLedgerRoot ?? easMachineStateRoot();
  const ledger = (change: (claims: Map<string, EasBuildClaim>) => void) =>
    changeEasBuildLedger(ledgerRoot, change).catch((error: unknown) =>
      note(`eas   could not update the EAS builds ledger: ${error instanceof Error ? error.message : String(error)}`),
    );
  const mayExist = `eas   EAS may have accepted the build before eas build ended; check npx eas-cli build:list --platform ${platform} and cancel it with npx eas-cli build:cancel <id>`;
  return withDrainingCancellation(
    args.context,
    signal,
    async () => {
      try {
        const auth = await (args.auth ?? (() => checkEasAuth({ context: args.context, projectRoot: root })))();
        if (auth.failed)
          throw new EasFailure(
            'STIM_EAS_UNAVAILABLE',
            auth.reason ?? 'eas-cli is not logged in',
            auth.remedy ?? 'Run eas login, then retry.',
          );
        found = await lookUpEasBuild({ ...args, ...(signal ? { signal } : {}) });
        await cancelOrphanedEasBuilds(found, { platform, ledgerRoot, note, signal });
        let buildId = found.buildId;
        if (!buildId) {
          if (found.autoIncrement)
            throw new EasFailure(
              'STIM_BAD_ARG',
              `EAS profile ${profile} sets autoIncrement, so starting a build with it could edit project files.`,
              'Name a development profile without autoIncrement in remote.easBuildFallback.',
            );
          const native = await syncedNativeProject(root, platform);
          if (native)
            throw new EasFailure(
              'STIM_BAD_ARG',
              native.rules === '.easignore'
                ? `expo-updates is installed and the project has a .easignore, which Stim does not evaluate, so eas build could rewrite ${native.file} and other native files in this checkout.`
                : `expo-updates is installed and ${native.file} is not ignored by Git, so eas build could rewrite native files in this checkout.`,
              'Build here, or start the EAS build yourself with eas build.',
            );
          throwIfCancelled(signal, 'EAS build');
          const key = randomUUID().replaceAll('-', '').slice(0, 12);
          const ownerToken = captureProcessToken(process.pid);
          const easProjectId = found.projectId;
          try {
            if (!ownerToken) throw new Error('Stim could not read its own process identity');
            await changeEasBuildLedger(ledgerRoot, (claims) =>
              claims.set(key, {
                key,
                ownerPid: process.pid,
                ownerToken,
                projectRoot: root,
                easProjectId,
                platform,
                profile,
                startedAt: new Date().toISOString(),
                submitPid: null,
                submitToken: null,
                buildId: null,
              }),
            );
          } catch (error) {
            throw new EasFailure(
              'STIM_CLAIM_UNAVAILABLE',
              `Stim could not record the EAS build it would start in ${easBuildLedgerFile(ledgerRoot)} (${error instanceof Error ? error.message : String(error)}), so it starts none`,
              'Build here. The file lists EAS builds that may still run, so check them with npx eas-cli build:list before you move it aside.',
            );
          }
          if (signal?.aborted) {
            await ledger((claims) => claims.delete(key));
            throwIfCancelled(signal, 'EAS build');
          }
          claimKey = key;
          note(`eas   starting an EAS build with profile ${profile} for fingerprint ${found.fingerprint.slice(0, 8)}`);
          submitting = true;
          let id: unknown = null;
          let submit: ChildProcess | null = null;
          let recordingSubmit: Promise<void> | undefined;
          const waitForId = () => {
            if (signal?.reason === 'SIGINT')
              note(
                'eas   waiting for eas build to print the build ID so Stim can cancel it; interrupt again to stop now',
              );
          };
          const stopSubmit = () => {
            const child = submit;
            submit = null;
            if (!child) return;
            if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
              try {
                process.kill(-child.pid, 'SIGINT');
              } catch {}
            }
            note(mayExist);
          };
          if (process.platform !== 'win32') signal?.addEventListener('abort', waitForId, { once: true });
          if (args.context) operationState(args.context).exitCleanups.add(stopSubmit);
          try {
            const queued: unknown = JSON.parse(
              await found.runDetached(
                [
                  'build',
                  '--platform',
                  platform,
                  '--profile',
                  profile,
                  '--no-wait',
                  '--json',
                  '--message',
                  `Stim: no build slot was free (${key})`,
                ],
                EAS_BUILD_START_TIMEOUT_MS,
                (child) => {
                  submit = child;
                  const pid = child.pid;
                  const token = pid === undefined ? null : captureProcessToken(pid);
                  // A Stim run killed before this write lands leaves an entry with no submit. The next sweep then
                  // looks the build up once and drops the entry, so a build EAS accepts after that lookup goes
                  // untracked; the window is one ledger write.
                  if (pid !== undefined && token)
                    recordingSubmit = ledger((claims) => {
                      const claim = claims.get(key);
                      if (claim) Object.assign(claim, { submitPid: pid, submitToken: token });
                    });
                },
              ),
            );
            id = object(Array.isArray(queued) ? queued[0] : queued).id;
          } catch {
          } finally {
            signal?.removeEventListener('abort', waitForId);
            if (args.context) operationState(args.context).exitCleanups.delete(stopSubmit);
            await recordingSubmit;
          }
          if (typeof id !== 'string' || !id)
            throw new EasFailure(
              'STIM_EAS_UNAVAILABLE',
              `eas build with profile ${profile} failed or printed no build ID.`,
              `Run npx eas-cli build --platform ${platform} --profile ${profile} to read the error.`,
            );
          submitting = false;
          pending = buildId = id;
          await ledger((claims) => {
            const claim = claims.get(key);
            if (claim) claim.buildId = id;
          });
          note(`eas   build ${id} queued`);
          const { status, error } = await waitForEasBuild(found, id, {
            note,
            ...(signal ? { signal } : {}),
            sleep: args.sleep ?? ((ms) => cancellableSleep(ms, { signal, what: 'EAS build' })),
          });
          pending = null;
          await ledger((claims) => claims.delete(key));
          if (status !== 'FINISHED')
            throw new EasFailure(
              'STIM_EAS_UNAVAILABLE',
              `EAS build ${id} ended ${status.toLowerCase()}${error ? `: ${error}` : '.'}`,
              `Run npx eas-cli build:view ${id} to read why.`,
            );
        }
        const cacheKey = easCacheKey(found.projectId, buildId, false);
        lock = acquireBuildLock({ platform, key: cacheKey, root });
        if (!lock.acquired) note(`eas   waiting for another run that is downloading EAS build ${buildId}`);
        while (!lock.acquired && lock.held) {
          await waitForBuild({
            platform,
            key: cacheKey,
            resolve: () => null,
            out: note,
            sleep: args.sleep ?? ((ms) => cancellableSleep(ms, { signal, what: 'EAS build' })),
          });
          lock = acquireBuildLock({ platform, key: cacheKey, root });
        }
        const path = await downloadEasBuild(args, lock, buildId, found.run);
        note(`eas   artifact ready ${found.fingerprint.slice(0, 8)}`);
        return { ok: true, path, fingerprint: found.fingerprint, cacheKey, buildId, started: found.buildId === null };
      } catch (error) {
        if (submitting) note(mayExist);
        const started = pending;
        if (started) {
          note(`eas   cancelling EAS build ${started}`);
          const key = claimKey;
          await found?.runDetached(['build:cancel', started]).then(
            () => (key ? ledger((claims) => claims.delete(key)) : undefined),
            () => note(`eas   could not cancel EAS build ${started}; run npx eas-cli build:cancel ${started}`),
          );
        }
        throwIfCancelled(signal, 'EAS build');
        return easFailure(error, 'the same Stim command');
      } finally {
        releaseBuildLock(lock);
        if (args.context && isTermination(args.context.signal.reason))
          operationState(args.context).cancelled ??= 'terminated by SIGTERM';
      }
    },
    { drainTermination: true },
  );
}
