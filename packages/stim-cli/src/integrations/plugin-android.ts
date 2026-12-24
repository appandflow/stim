import { existsSync } from 'node:fs';
import { mkdir, rm, stat } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { buildCacheKey, filesystemBuildCapability } from '../cache/build-cache.ts';
import { explainBuildMiss, skippedMissReason } from '../cache/miss-reason.ts';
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
import { devServerProbeAt } from '../stimd/metro/state.ts';
import { workspaceOutputDir } from '../workspace/paths.ts';
import { namedBuildMachine, OffloadRefusal, requireLocalBuild } from '../build-placement.ts';
import type { AndroidProject } from './android-project.ts';
import { inspectApk } from './native-android-cache.ts';
import { PLAN_SKIPS_PLUGIN_CACHE } from './plugin-ios.ts';
import { androidMachineInputs } from './native-gradle-artifact-inputs.ts';
import { fingerprintNativeInputs } from './native-inputs.ts';
import { keyAfterBuild, pluginCacheIdentity, type PluginCacheIdentity } from './plugin-cache.ts';

const TAIL_LINES = 20;

type Awaitable<T> = T | Promise<T>;

/** An Android project type's own facts, as plain functions over plain data; the host builds the run and plan. */
export interface AndroidPlugin {
  /** The module's cache plan for a build, checked only as an object; a throw is a reason to build uncached. */
  cache?(input: Parameters<ProjectPluginAndroid['build']>[0]): Promise<Record<string, unknown>>;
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
  version: string;
  /** The lockfile integrity of a plugin installed with `stim plugin add`; absent for one loaded from a directory. */
  integrity?: string;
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
          workspaceOutputDir(root),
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
  const plan = androidProcessRuntime(
    async () => {
      const prepared = await prepareMetro();
      if (!prepared.ok) return prepared;
      const at = prepared.prepared.metroPort;
      if (at !== null) {
        const url: Record<string, string> = {};
        for (const [name, value] of Object.entries(launch.devServerExtras ?? {}))
          url[name] = fillDevServerUrl(value, at);
        plan.launchExtras = { ...launch.extras, ...url };
        const probe = devServerProbeAt(root);
        plan.devServer = probe ? { port: at, path: probe.path } : { port: at };
      }
      return { ok: true, prepared: { metroPort: null } };
    },
    'process',
    launch.extras,
  );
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
  const local = `the plugin ${source.package} builds this ${source.name} project with its own module, on this machine`;
  const uncached = `${local} and with no cache`;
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
      const placed = placementRefusal(options.remoteBuild, android.cache ? local : uncached);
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
          missReason: skippedMissReason(android.cache ? PLAN_SKIPS_PLUGIN_CACHE : uncached),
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
    artifact: ({ operation, writer, buildPlan, target, out, estimates }) => {
      const env = operation?.env ?? {};
      const signal = operation ? (runCancellationSignal(operation) ?? operation.signal) : undefined;
      const sdk = androidHome(env);
      // @ref LLP 0014#use-fixed-invocations -- Gradle finds the SDK Stim uses, as the native Gradle build passes it
      const injected: NodeJS.ProcessEnv =
        !env.ANDROID_HOME && !env.ANDROID_SDK_ROOT && existsSync(sdk) ? { ANDROID_HOME: sdk } : {};
      const buildEnv = { ...env, ...injected };
      // On Windows `process.env` looks names up case-insensitively and a spread copy does not, so the key reads the
      // declared names through the operation's own environment with only the injected SDK on top.
      const keyEnv = new Proxy(env, {
        get: (envTarget, name) =>
          typeof name === 'string' && Object.hasOwn(injected, name) ? injected[name] : Reflect.get(envTarget, name),
      });
      const input = { root, variant: buildPlan.variant, release: buildPlan.release, abi: target.abi, env: buildEnv };
      let cached: PluginCacheIdentity | null = null;
      let ineligible = uncached;
      let compiledPackage: string | null = null;
      const read = (cache: NonNullable<AndroidPlugin['cache']>) =>
        pluginCacheIdentity({
          source,
          member: 'android.cache',
          root,
          build: { variant: buildPlan.variant, release: buildPlan.release, abi: target.abi },
          plan: () => cache(input),
          toolchain: async () => {
            const machine = await androidMachineInputs(env, signal);
            const java = Object.fromEntries(
              ['JAVA_OPTS', 'JAVA_TOOL_OPTIONS', '_JAVA_OPTIONS', 'GRADLE_OPTS'].map((name) => [
                name,
                env[name] ?? null,
              ]),
            );
            return { machine: (await fingerprintNativeInputs(machine.inputs, { parameters: java, signal })).hash };
          },
          env: keyEnv,
          signal,
        });
      const keyed = ({ snapshot }: PluginCacheIdentity) => ({
        hash: snapshot.hash,
        key: buildCacheKey('android', snapshot.hash, {
          variant: buildPlan.variant ?? (buildPlan.release ? 'release' : 'debug'),
          abi: target.abi,
        }),
      });
      const verified = async (path: string) =>
        (await inspectApk(path, sdk, target.abi, operation, signal)).androidPackage;
      return {
        compiler: source.buildTool,
        localCacheOnly: true,
        identity: async () => {
          if (!android.cache) return { cacheIneligible: uncached };
          const found = await read(android.cache);
          if ('cacheIneligible' in found) {
            ineligible = found.cacheIneligible;
            return found;
          }
          cached = found;
          return keyed(found);
        },
        cache: () =>
          filesystemBuildCapability({
            context: operation,
            sources: cached?.sources ?? null,
            readAppId: async (path) => {
              const androidPackage = await verified(path);
              if (compiledPackage !== null && androidPackage !== compiledPackage)
                throw new Error('The APK package does not match the build.');
              return androidPackage;
            },
          }),
        prepare: async () => {},
        reconcile: async () => ({ identity: cached && keyed(cached), rekeyedBy: [], cacheRefusal: null }),
        validate: async () => {
          if (!cached || !android.cache) return null;
          return keyAfterBuild(cached, await read(android.cache), keyed(cached), (line) =>
            operation?.output('stderr', `${line}\n`),
          );
        },
        materialize: async (_key, path) => {
          try {
            return { apkPath: path, directory: null, androidPackage: await verified(path) };
          } catch {
            signal?.throwIfAborted();
            return null;
          }
        },
        explain: (rekeyedBy) => {
          if (!cached) return { reason: skippedMissReason(ineligible), diff: null };
          const { reason } = explainBuildMiss({
            root,
            platform: 'android',
            current: { hash: cached.snapshot.hash, sources: cached.sources },
            rekeyedBy,
          });
          return { reason, diff: null };
        },
        untrackedLine: () => null,
        expoCache: null,
        offload: null,
        compile: async (): Promise<BuildAndroidResult> => {
          if (!operation || !signal) throw new Error('A plugin Android build requires an operation context.');
          const unverifiable = verifierProblem(sdk);
          if (unverifiable) return unverifiable;
          const fix = `Read the build log, fix the ${source.name} project or the plugin ${source.package}, then retry.`;
          const { argv, env: runEnv } = await android.build(input);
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
            env: runEnv,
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
            compiledPackage = await verified(apkPath);
            return {
              ok: true,
              apkPath,
              apkNote: null,
              androidPackage: compiledPackage,
              lastLines: run.transcript.slice(-TAIL_LINES),
              durationMs: run.durationMs,
            };
          } catch (error) {
            signal.throwIfAborted();
            return failure(`The APK that the plugin ${source.package} built could not be verified: ${message(error)}`);
          }
        },
      };
    },
  };
}
