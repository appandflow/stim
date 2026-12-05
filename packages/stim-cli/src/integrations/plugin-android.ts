import { existsSync } from 'node:fs';
import chalk from 'chalk';
import { mkdir, rm, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { skippedMissReason } from '../cache/miss-reason.ts';
import { androidProcessRuntime, type AndroidRuntimePlan } from '../commands/android/launch.ts';
import { resolveVariant } from '../commands/android/support.ts';
import { planFlagRefusal, planPayload } from '../commands/build-plan.ts';
import { androidHome, findBuildTool } from '../devices/android.ts';
import { validateDeviceSlot } from '../devices/device-slots.ts';
import { runCaptured } from '../engine/deps.ts';
import type { BuildAndroidResult } from '../engine/gradle.ts';
import { runCancellationSignal } from '../engine/native-run.ts';
import { statsProjectKey } from '../engine/stats.ts';
import { HEARTBEAT_INTERVAL_MS } from '../engine/xcode.ts';
import { getExecutor } from '../exec.ts';
import type { Finding } from '../diagnostics/doctor.ts';
import {
  fillDevServerUrl,
  type ProjectPluginAndroid,
  type ProjectPluginAndroidLaunch,
  type ProjectPluginAndroidTarget,
} from '../project-plugin.ts';
import { devServerAnswers } from '../ports.ts';
import { recordedDevServerProbe } from '../stimd/metro/state.ts';
import { LAUNCH_UNVERIFIED } from '../engine/launch-verify.ts';
import { reverseMetroPorts } from '../engine/app-install.ts';
import { workspaceDir } from '../workspace/paths.ts';
import { namedBuildMachine, OffloadRefusal, requireLocalBuild } from '../build-placement.ts';
import type { AndroidProject } from './android-project.ts';
import { inspectApk } from './native-android-cache.ts';

const TAIL_LINES = 20;

type Awaitable<T> = T | Promise<T>;

/** An Android project type's own facts, as plain functions over plain data; the host builds the run and plan. */
export interface AndroidPlugin {
  variantProblem(variant: string | null): Awaitable<{ message: string; remedy: string } | null>;
  build: ProjectPluginAndroid['build'];
  /** The built APK and the failure diagnostics, read from the build's output and exit; `error` is a spawn failure. */
  result(run: {
    lines: readonly string[];
    exitCode: number | null;
    error: string | null;
  }): Awaitable<{ apk: string | null; diagnostics: string[] }>;
  doctor(): Awaitable<Finding[]>;
}

export interface AndroidPluginSource {
  id: string;
  name: string;
  package: string;
  buildTool: string;
  android: AndroidPlugin;
}

type Failed = (
  reason: string,
  remedy: string,
  run?: { transcript: string[]; durationMs: number },
) => BuildAndroidResult;

const failedBuild: Failed = (reason, remedy, run) => ({
  ok: false,
  code: 'STIM_BUILD_FAILED',
  reason,
  remedy,
  diagnostics: [],
  truncated: 0,
  lastLines: run?.transcript.slice(-TAIL_LINES) ?? [],
  durationMs: run?.durationMs ?? 0,
});

/** The refusal a run gives when the build placement keeps a plugin build, which never offloads, off this machine. */
function placementRefusal(
  selected: string | undefined,
  reason: string,
): { code: string; message: string; remedy: string } | null {
  if (selected === undefined) return null;
  try {
    if (namedBuildMachine(selected)) throw new OffloadRefusal(selected, reason);
    requireLocalBuild(selected, reason);
    return null;
  } catch (error) {
    if (!(error instanceof OffloadRefusal)) throw error;
    return { code: error.code, message: error.message, remedy: error.remedy };
  }
}

/** Why the SDK at `sdk` cannot verify a plugin's APK, or null when it has apksigner and aapt2. */
function verifierProblem(sdk: string): BuildAndroidResult | null {
  return findBuildTool(['apksigner'], { home: sdk }) && findBuildTool(['aapt2'], { home: sdk })
    ? null
    : failedBuild(
        `Stim verifies the APK that a plugin builds with apksigner and aapt2, and the Android SDK at ${sdk} does not have both.`,
        'Install the Android SDK build-tools, or set ANDROID_HOME to an SDK that has them, then retry.',
      );
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// @ref LLP 0014#use-fixed-invocations -- on Windows only a native .exe starts without a shell or an interpreter that search the project root
export function startsWithoutLookup(program: string, platform: NodeJS.Platform = process.platform): boolean {
  return platform !== 'win32' || /\.exe$/i.test(program);
}

// @ref LLP 0014#use-fixed-invocations -- the manifest's program and argument list run as written, with no shell
export function pluginAndroidProject(
  root: string,
  plugin: { name: string; package: string; dir: string },
  { build, launch = {} }: ProjectPluginAndroidTarget & { build: NonNullable<ProjectPluginAndroidTarget['build']> },
  devServer = false,
): AndroidProject {
  const uncached = `the plugin ${plugin.package} builds this ${plugin.name} project with its own command, on this machine and with no cache`;
  const variantProblem = (variant: string | null) =>
    variant === null || variant === 'debug' || (variant === 'release' && build.release)
      ? null
      : {
          code: 'STIM_BAD_ARG',
          reason: `The plugin ${plugin.package} declares no Android build for the variant "${variant}".`,
          remedy: `Use ${build.release ? 'debug or release' : 'debug, the one variant it declares'}.`,
        };
  return {
    isExpo: false,
    packageRemedy: `Check the package name of the APK that the plugin ${plugin.package} builds.`,
    appIds: () => ({ bundleId: null, androidPackage: null }),
    variantProblem,
    targets: ['emulator'],
    eas: false,
    runtimeKind: () => 'process',
    plan: async (options, { context, settings }) => {
      if (options.easProfile !== undefined) return { refusal: planFlagRefusal('--eas-profile') };
      if (options.remote !== undefined) return { refusal: planFlagRefusal('--remote') };
      const placed = placementRefusal(options.remoteBuild, uncached);
      if (placed) return { refusal: placed };
      const refused = variantProblem(resolveVariant(options.variant, settings));
      if (refused) return { refusal: { code: refused.code, message: refused.reason, remedy: refused.remedy } };
      const planned = planPayload(
        {
          root,
          platform: 'android',
          slot: validateDeviceSlot(options.slot),
          projectKey: statsProjectKey({ root, commonDir: context.gitCommonDir, repoRoot: context.repoRoot }),
        },
        {
          fingerprint: null,
          cacheKey: null,
          cacheHit: false,
          cacheSkipped: false,
          provider: null,
          prebuild: null,
          missReason: skippedMissReason(uncached),
          refusal: null,
        },
      );
      return {
        ...planned,
        buildPlacement: {
          preference: options.remoteBuild ?? 'auto',
          reason: 'builds on this machine: a plugin build does not run on a build machine',
        },
      };
    },
    runtime: (args) => pluginAndroidRuntime(root, launch, devServer, args),
    artifact: ({ operation, writer, buildPlan, target, out, estimates }) => ({
      compiler: `the plugin ${plugin.package}`,
      identity: async () => ({ cacheIneligible: uncached }),
      cache: () => {
        throw new Error(uncached);
      },
      prepare: async () => {},
      reconcile: async () => ({ identity: null, rekeyedBy: [], cacheRefusal: null }),
      validate: async () => null,
      materialize: async () => null,
      explain: () => ({ reason: skippedMissReason(uncached), diff: null }),
      untrackedLine: () => null,
      expoCache: null,
      offload: null,
      compile: async (): Promise<BuildAndroidResult> => {
        if (!operation) throw new Error('A plugin Android build requires an operation context.');
        const signal = runCancellationSignal(operation) ?? operation.signal;
        const failed = failedBuild;
        const [executable, ...declared] = (buildPlan.release && build.release) || build.debug;
        const manifest = `the Android build command in the package.json of the plugin ${plugin.package}`;
        const sdk = androidHome(operation.env);
        const unverifiable = verifierProblem(sdk);
        if (unverifiable) return unverifiable;
        // @ref LLP 0014#use-fixed-invocations -- a bare name resolves on PATH from the plugin's directory, never from the project root
        const program = getExecutor().findExecutable(executable, { cwd: plugin.dir, env: operation.env });
        const install = `Install ${executable}${isAbsolute(executable) ? '' : ' and put it on PATH'}, or correct ${manifest}.`;
        if (!program)
          return failed(
            `The plugin ${plugin.package} could not start ${executable}: it is not ${isAbsolute(executable) ? 'an executable file' : 'on PATH'}.`,
            install,
          );
        if (!startsWithoutLookup(program))
          return failed(
            `On Windows a plugin build runs only a native .exe, and the plugin ${plugin.package} resolved ${executable} to ${program}.`,
            `Point ${manifest} at the .exe of the program.`,
          );
        const output = join(
          workspaceDir(root),
          'plugin-build',
          `android-${buildPlan.release ? 'release' : 'debug'}.apk`,
        );
        await mkdir(dirname(output), { recursive: true });
        await rm(output, { recursive: true, force: true });
        const run = await runCaptured({
          cmd: program,
          args: declared.map((arg) => (arg === '{root}' ? root : arg === '{output}' ? output : arg)),
          cwd: root,
          env: operation.env,
          spawn: (file, spawnArgs, options) => getExecutor().spawn(file, spawnArgs, options),
          now: Date.now,
          heartbeatMs: HEARTBEAT_INTERVAL_MS,
          onHeartbeat: out,
          logWriter: writer,
          event: 'plugin_build',
          label: 'build',
          estimateMs: estimates().coldBuildMs,
        });
        if (run.error)
          return failed(
            `The plugin ${plugin.package} could not start ${executable}: ${message(run.error)}`,
            install,
            run,
          );
        if (run.code !== 0)
          return failed(
            `The Android build command of the plugin ${plugin.package} (${executable}) ${run.code === null ? `was stopped by ${run.signal ?? 'a signal'}` : `exited with code ${run.code}`}.`,
            `Read the build log, fix the ${plugin.name} project or ${manifest}, then retry.`,
            run,
          );
        if (!(await stat(output).catch(() => null))?.isFile())
          return failed(
            `The Android build command of the plugin ${plugin.package} (${executable}) exited with code 0 and wrote no APK at ${output}.`,
            `Check that ${manifest} writes its APK to the {output} argument.`,
            run,
          );
        try {
          const { androidPackage } = await inspectApk(output, sdk, target.abi, operation, signal);
          return {
            ok: true,
            apkPath: output,
            apkNote: null,
            androidPackage,
            lastLines: run.transcript.slice(-TAIL_LINES),
            durationMs: run.durationMs,
          };
        } catch (error) {
          signal.throwIfAborted();
          return failed(
            `The APK that the plugin ${plugin.package} built could not be verified: ${message(error)}`,
            `Make ${manifest} write one signed, standalone APK for the emulator's ABI.`,
            run,
          );
        }
      },
    }),
  };
}

// @ref LLP 0023#frozen-and-experimental-plugin-kinds -- the module returns the build argv and names the APK; Stim runs, verifies and installs it
// @ref LLP 0023#project-plugin-dev-server -- a debug launch ensures the dev server, reverses its port and passes its URL; it is verified when the process lives and the server answers
function devServerRuntime(
  root: string,
  prepareMetro: AndroidRuntimePlan['prepare'],
  launch: ProjectPluginAndroidLaunch,
): AndroidRuntimePlan {
  let port: number | null = null;
  const base = androidProcessRuntime(
    async () => ({ ok: true, prepared: { metroPort: null } }),
    'process',
    launch.extras,
  );
  const plan: AndroidRuntimePlan = {
    ...base,
    prepare: async () => {
      const prepared = await prepareMetro();
      if (!prepared.ok) return prepared;
      const at = prepared.prepared.metroPort;
      port = at;
      const url: Record<string, string> = {};
      if (at !== null)
        for (const [name, value] of Object.entries(launch.devServerExtras ?? {}))
          url[name] = fillDevServerUrl(value, at);
      plan.launchExtras = { ...launch.extras, ...url };
      return { ok: true, prepared: { metroPort: null } };
    },
    launch: async (_prepared, { serial, androidPackage, launchRelease }) => {
      if (port !== null) {
        const reversed = await reverseMetroPorts({ serial, metroPort: port });
        if (reversed.failed) return reversed;
      }
      return launchRelease({ serial, packageName: androidPackage, launchExtras: plan.launchExtras });
    },
    verify: async (prepared, context) => {
      const readiness = await base.verify(prepared, context);
      if (readiness.state !== true || port === null) return readiness;
      if (await devServerAnswers(port, recordedDevServerProbe(root))) {
        context.phase('verify', `dev server answers on port ${port}`);
        return readiness;
      }
      context.phase('verify', chalk.yellow(`UNVERIFIED: the dev server on port ${port} does not answer`));
      return { state: LAUNCH_UNVERIFIED };
    },
  };
  return plan;
}

function pluginAndroidRuntime(
  root: string,
  launch: ProjectPluginAndroidLaunch,
  devServer: boolean,
  { build, prepareMetro, phase }: Parameters<AndroidProject['runtime']>[0],
): AndroidRuntimePlan {
  return devServer && !build.release
    ? devServerRuntime(root, prepareMetro, launch)
    : androidProcessRuntime(
        async () => {
          phase('metro', 'skipped (native process)');
          return { ok: true, prepared: { metroPort: null } };
        },
        'process',
        launch.extras,
      );
}

export function pluginAndroidModuleProject(
  root: string,
  source: AndroidPluginSource,
  launch: ProjectPluginAndroidLaunch = {},
  devServer = false,
): AndroidProject {
  const { android } = source;
  const uncached = `the plugin ${source.package} builds this ${source.name} project with its own module, on this machine and with no cache`;
  const variantProblem: AndroidProject['variantProblem'] = async (variant) => {
    const problem = await android.variantProblem(variant);
    return problem && { code: 'STIM_BAD_ARG', reason: problem.message, remedy: problem.remedy };
  };
  return {
    isExpo: false,
    packageRemedy: `Check the package name of the APK that the plugin ${source.package} builds.`,
    appIds: () => ({ bundleId: null, androidPackage: null }),
    variantProblem,
    targets: ['emulator'],
    eas: false,
    runtimeKind: () => 'process',
    plan: async (options, { context, settings }) => {
      if (options.easProfile !== undefined) return { refusal: planFlagRefusal('--eas-profile') };
      if (options.remote !== undefined) return { refusal: planFlagRefusal('--remote') };
      const placed = placementRefusal(options.remoteBuild, uncached);
      if (placed) return { refusal: placed };
      const refused = await variantProblem(resolveVariant(options.variant, settings));
      if (refused) return { refusal: { code: refused.code, message: refused.reason, remedy: refused.remedy } };
      const planned = planPayload(
        {
          root,
          platform: 'android',
          slot: validateDeviceSlot(options.slot),
          projectKey: statsProjectKey({ root, commonDir: context.gitCommonDir, repoRoot: context.repoRoot }),
        },
        {
          fingerprint: null,
          cacheKey: null,
          cacheHit: false,
          cacheSkipped: false,
          provider: null,
          prebuild: null,
          missReason: skippedMissReason(uncached),
          refusal: null,
        },
      );
      return {
        ...planned,
        buildPlacement: {
          preference: options.remoteBuild ?? 'auto',
          reason: 'builds on this machine: a plugin build does not run on a build machine',
        },
      };
    },
    runtime: (args) => pluginAndroidRuntime(root, launch, devServer, args),
    artifact: ({ operation, writer, buildPlan, target, out, estimates }) => ({
      compiler: source.buildTool,
      identity: async () => ({ cacheIneligible: uncached }),
      cache: () => {
        throw new Error(uncached);
      },
      prepare: async () => {},
      reconcile: async () => ({ identity: null, rekeyedBy: [], cacheRefusal: null }),
      validate: async () => null,
      materialize: async () => null,
      explain: () => ({ reason: skippedMissReason(uncached), diff: null }),
      untrackedLine: () => null,
      expoCache: null,
      offload: null,
      compile: async (): Promise<BuildAndroidResult> => {
        if (!operation) throw new Error('A plugin Android build requires an operation context.');
        const signal = runCancellationSignal(operation) ?? operation.signal;
        const sdk = androidHome(operation.env);
        const unverifiable = verifierProblem(sdk);
        if (unverifiable) return unverifiable;
        const fix = `Read the build log, fix the ${source.name} project or the plugin ${source.package}, then retry.`;
        const { argv, env } = await android.build({
          root,
          variant: buildPlan.variant,
          release: buildPlan.release,
          abi: target.abi,
          // @ref LLP 0014#use-fixed-invocations -- Gradle finds the SDK Stim uses, as the native Gradle build passes it
          env: {
            ...operation.env,
            ...(!operation.env.ANDROID_HOME && !operation.env.ANDROID_SDK_ROOT && existsSync(sdk)
              ? { ANDROID_HOME: sdk }
              : {}),
          },
        });
        const [program, ...args] = argv;
        if (!startsWithoutLookup(program))
          return failedBuild(
            `On Windows a plugin build runs only a native .exe, and android.build() of the plugin ${source.package} returned ${program}.`,
            'Build this project on macOS or Linux.',
          );
        const run = await runCaptured({
          cmd: program,
          args,
          cwd: root,
          env,
          spawn: (file, spawnArgs, options) => getExecutor().spawn(file, spawnArgs, options),
          managedContext: operation,
          now: Date.now,
          heartbeatMs: HEARTBEAT_INTERVAL_MS,
          onHeartbeat: out,
          logWriter: writer,
          event: `${source.id}_build`,
          label: 'build',
          estimateMs: estimates().coldBuildMs,
        });
        const { apk, diagnostics } = await android.result({
          lines: run.transcript,
          exitCode: run.code,
          error: run.error ? String(run.error) : null,
        });
        const failure = (reason: string) => ({
          ...failedBuild(reason, fix, run),
          diagnostics: diagnostics.slice(0, 10).map((text) => ({ message: text })),
          truncated: Math.max(0, diagnostics.length - 10),
        });
        if (run.error) return failure(`${source.buildTool} could not start: ${message(run.error)}`);
        if (run.code !== 0)
          return failure(
            `${source.buildTool} ${run.code === null ? `was stopped by ${run.signal ?? 'a signal'}` : `exited with code ${run.code}`}.`,
          );
        const apkPath = apk === null ? null : isAbsolute(apk) ? apk : resolve(root, apk);
        if (!apkPath || !(await stat(apkPath).catch(() => null))?.isFile())
          return failure(
            apkPath
              ? `${source.buildTool} exited with code 0 and the plugin ${source.package} named ${apkPath}, which is not a file.`
              : `${source.buildTool} exited with code 0 and the plugin ${source.package} named no APK.`,
          );
        try {
          const { androidPackage } = await inspectApk(apkPath, sdk, target.abi, operation, signal);
          return {
            ok: true,
            apkPath,
            apkNote: null,
            androidPackage,
            lastLines: run.transcript.slice(-TAIL_LINES),
            durationMs: run.durationMs,
          };
        } catch (error) {
          signal.throwIfAborted();
          return failure(`The APK that the plugin ${source.package} built could not be verified: ${message(error)}`);
        }
      },
    }),
  };
}
