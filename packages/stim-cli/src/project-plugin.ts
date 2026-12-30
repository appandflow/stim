import { readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isJsonObject } from '@stim-cli/core/state';

export const PROJECT_API_VERSION = 3 as const;

const PROJECT_API_VERSIONS: readonly number[] = [1, 2, PROJECT_API_VERSION];
const SPOKEN = `${PROJECT_API_VERSIONS.slice(0, -1).join(', ')} and ${PROJECT_API_VERSION}`;

/** Whether a manifest's `kinds.project` integer is `at` or a later one, so it may use what `at` added. */
const speaks = (version: unknown, at: number): boolean => typeof version === 'number' && version >= at;

/**
 * One build command of a project plugin target: the executable, then its arguments. The executable is an absolute
 * path or a bare command name that Stim finds on `PATH`, never a relative path, and on Windows a `.exe`. Stim runs
 * the list in the project root with no shell. An argument that is exactly `{root}` becomes the project root and one
 * that is exactly `{output}` becomes the path Stim expects the build to write; `{output}` appears exactly once, and
 * no other argument contains a `{name}`.
 */
export type ProjectPluginCommand = readonly [executable: string, ...args: string[]];

/**
 * The Android build of a project plugin: `stim android` runs it, then installs and launches the APK it wrote. Under
 * `kinds.project` 3 a target without `build` is built by the plugin's `module` (`ProjectPluginAndroid`).
 */
export interface ProjectPluginAndroidTarget {
  /** `kinds.project` 3 only: what Stim passes to every launch of the app. Default: nothing. */
  launch?: ProjectPluginAndroidLaunch;
  /**
   * The declared build command. Required under `kinds.project` 1 and 2; under 3, without it the plugin's `module`
   * builds the target, and with it the module's `android` is never loaded.
   */
  build?: {
    /** The command for the default build and for `--variant debug`. */
    debug: ProjectPluginCommand;
    /** The command for `--variant release`. Without it a release build refuses. */
    release?: ProjectPluginCommand;
    /** What the command writes at `{output}`: one signed, standalone APK. */
    output: 'apk';
  };
}

/**
 * The macOS build of a project plugin, `kinds.project` 2 or later: `stim macos` runs it, then copies the app bundle it
 * wrote into the workspace, gives the copy the workspace's bundle id, signs it ad hoc and launches it.
 */
export interface ProjectPluginMacosTarget {
  build: {
    /** The command `stim macos` runs. */
    debug: ProjectPluginCommand;
    /** A release command, read and checked; `stim macos` builds only `debug`. */
    release?: ProjectPluginCommand;
    /**
     * What the command writes at `{output}`: one `.app` bundle. `{output}` is a path ending in `.app` in an empty
     * folder Stim owns.
     */
    output: 'app';
  };
  /**
   * Files Stim writes into `Contents/Resources` of the app before it signs it, at most 4: each key is a plain file
   * name the export does not write, and each value is the file's text, at most 4096 characters, where every
   * `{bundleId}` becomes the workspace's bundle id.
   */
  resources?: Readonly<Record<string, string>>;
}

/**
 * The iOS target of a project plugin, `kinds.project` 2 or later: the plugin's `module` builds it. Under 2 it is an
 * empty object; under 3 it may hold `launch`, what Stim passes to every launch of the app (default: nothing).
 */
export type ProjectPluginIosTarget = Record<string, never> | { launch?: ProjectPluginIosLaunch };

/**
 * What Stim passes to every `simctl launch` of a plugin's iOS app, on this Mac's simulators. Stim records the resolved
 * list with the launch, and `stim revive` relaunches from that record without reading the manifest.
 */
export interface ProjectPluginIosLaunch {
  /**
   * Up to 16 arguments Stim passes after the bundle id, in order. Each is a string of at most 256 characters with no
   * control character and no `{name}` placeholder. Default: none.
   */
  arguments?: readonly string[];
  /**
   * Up to 16 arguments Stim passes after `arguments` when the launch uses the plugin's `devServer`: a Debug launch on a
   * simulator of this Mac. Each follows the rules of `arguments`, except that every `{devServerUrl}` becomes the URL the
   * app reaches the dev server at, such as `http://localhost:8082`. Needs `devServer`. Default: none.
   */
  devServerArguments?: readonly string[];
}

/**
 * What Stim passes to every `am start` of a plugin's Android app, on an emulator. Stim records the resolved extras
 * with the launch, and `stim revive` relaunches from that record without reading the manifest.
 */
export interface ProjectPluginAndroidLaunch {
  /**
   * Up to 16 string extras of the launch intent (`am start --es <name> <value>`). Each name matches
   * `[A-Za-z_][A-Za-z0-9_.]*` and is at most 256 characters; each value is a string of at most 256 characters with no
   * control character and no `{name}` placeholder. Default: none.
   */
  extras?: Readonly<Record<string, string>>;
  /**
   * Up to 16 string extras Stim adds to `extras` when the launch uses the plugin's `devServer`: a debug build on an
   * emulator, after Stim reverses the dev server's port with `adb reverse`. Each follows the rules of `extras`, except
   * that every `{devServerUrl}` in a value becomes the URL the app reaches the dev server at, such as
   * `http://localhost:8082`. A name may not also be in `extras`. Needs `devServer`. Default: none.
   */
  devServerExtras?: Readonly<Record<string, string>>;
}

/**
 * The dev server of a project plugin's type, `kinds.project` 3: `stim start` runs it, and so does a debug launch of an
 * app of the type. Stim's daemon runs it in the project root with no shell, in its own process group, on the
 * workspace's dev-server port, and stops it by signalling that group. Stim reads it from the manifest only to start the
 * server; status, stop and a restart read what Stim recorded when it started it.
 */
export interface ProjectPluginDevServer {
  /**
   * The command, under the executable rules of `ProjectPluginCommand`. An argument that is exactly `{root}` becomes the
   * project root and one that is exactly `{port}` becomes the port; no other argument contains a `{name}`.
   */
  command: ProjectPluginCommand;
  /**
   * Up to 8 environment variables Stim adds, each name matching `[A-Za-z_][A-Za-z0-9_]*` and each value a string of at
   * most 256 characters with no control character. In a value, every `{port}` becomes the port and every
   * `{devServerUrl}` becomes `http://localhost:<port>`. Default: none.
   */
  env?: Readonly<Record<string, string>>;
  /**
   * How Stim tells that the server answers: a GET of `http://localhost:<port><path>` that returns a 2xx status. `path`
   * starts with `/` and is at most 256 printable characters with no space.
   */
  ready: { path: string };
}

/**
 * The `stimPlugin.project` block of a project plugin's package.json. Stim reads it from disk to detect a project, list
 * its platforms and refuse an operation, and imports `module` only to serve an iOS operation or a `stim doctor` in a
 * root of this type that the plugin serves, or, for a plugin `plugins` names, when a cleanup pass reaches an output
 * folder this block declares: a folder that holds every marker is a project root of this type. Without `targets` Stim
 * builds and runs nothing there.
 */
export interface ProjectPluginManifest {
  /** Lowercase letters, digits and hyphens, starting with a letter, at most 40 characters; never the id of a project integration Stim bundles. */
  id: string;
  /** The project type as Stim prints it, such as `Godot`: one line of at most 40 characters. */
  name: string;
  /** One to 16 names of files directly in the project root: no path separator, no glob character. */
  markers: readonly string[];
  /**
   * `kinds.project` 3 only: 1 to 8 npm package names. A folder holding every marker is a project of this type only when
   * its `package.json` declares at least one of them in `dependencies`, `devDependencies` or `peerDependencies`. Stim
   * reads the file as JSON and resolves no module; a missing or unparseable `package.json` is no match.
   */
  packageDependencies?: readonly string[];
  /**
   * `kinds.project` 3 only: 1 to 4 names of folders directly in the project root that belong to the project, such as
   * `ios` and `android`. A command run in one of them acts on the project root, and discovery lists no separate project
   * there. A declared folder that does not exist is ignored.
   */
  ownedDirs?: readonly string[];
  /**
   * `kinds.project` 2 or later, and required by `targets.ios` and by a `targets.android` without `build`: the plugin's
   * ES module, a relative path of plain segments that resolves, symbolic links followed, to a file inside the plugin
   * directory. A plugin without either may name one for the top-level `doctor` and the output members.
   */
  module?: string;
  /**
   * The builds the plugin declares. `kinds.project` 1 declares only `android`; 2 adds `ios` and `macos`; 3 lets the
   * module build `android`.
   */
  targets?: {
    android?: ProjectPluginAndroidTarget;
    ios?: ProjectPluginIosTarget;
    macos?: ProjectPluginMacosTarget;
  };
  /** `kinds.project` 2 or later: the build-output folders a project of this type owns. At most 8. */
  outputs?: readonly ProjectPluginOutput[];
  /** `kinds.project` 2 or later: the type's tool caches outside the project that Stim reports and never deletes. At most 8. */
  caches?: readonly ProjectPluginCache[];
  /** `kinds.project` 2 or later: the GB a cold build of the type writes per platform, until the project has recorded builds. */
  headroomGb?: { ios?: number; android?: number };
  /** `kinds.project` 3 only: the type's dev server. Default: none, so `stim start` refuses and launches pass no dev server. */
  devServer?: ProjectPluginDevServer;
  /**
   * `kinds.project` 3 only: which lines of the app's device log are app errors. Default: none, so only native crash
   * reports count.
   */
  deviceLogErrors?: ProjectPluginDeviceLogErrors;
}

/**
 * The device log lines of a project plugin's app that are app errors, such as a runtime's own error report. Stim tests
 * every line it records from the app's process on a simulator, an emulator or an Android device, and records a line that matches as
 * an app error: `stim logs --errors` lists it and the launch prints it. Stim reads it from the manifest when it starts
 * the device log stream, with no plugin code loaded.
 */
export interface ProjectPluginDeviceLogErrors {
  /**
   * 1 to 8 JavaScript regular expressions, each at most 256 characters, compiled with no flags. A line is an app error
   * when one of them matches somewhere in the first 1024 characters of its message. Stim's daemon tests them on every
   * line of the device log in a worker every workspace shares, so a pattern must match in linear time: a nested
   * quantifier such as `(a+)+` can stall device logs for every workspace.
   */
  patterns: readonly string[];
  /** The level Stim records a matching line at. Default: `error`. */
  level?: 'error' | 'fatal';
}

/**
 * A build-output folder of a project plugin's projects, a Cargo `target/` in shape: Stim's Cargo trims and deletes
 * manage it. Every name is a file name with no path separator and no glob character. Stim reads it from the manifest
 * of each plugin `plugins` turns on, and keeps a copy of its own plugins' outputs for when they are not installed.
 */
export interface ProjectPluginOutput {
  /** The folder, directly in the project root. */
  dir: string;
  /** One to 16 files beside the folder that make it this type's output; a folder without them is not this output. */
  beside: readonly string[];
  /** Whether the folder is build output Stim may delete whole when idle. Default false. */
  deletedWhole?: boolean;
  /** Why warm does not copy the folder into a new worktree, one line. Default: warm copies it. */
  notCopied?: string;
  /** Entries the type writes in the folder; a folder holding one with no project beside it stays whole. */
  ownedEntries?: readonly string[];
  /** Files in the folder Stim never deletes. */
  keptFiles?: readonly string[];
  /** Folders in the folder Stim never enters. */
  unenteredDirs?: readonly string[];
  /** Folders in the folder that are not Cargo profiles. */
  notProfiles?: readonly string[];
  /** The entry in the folder holding the type's own records of when each profile was last used. */
  useRecord?: string;
}

/** A tool cache of a project plugin's type: a folder under the home folder that pressure rung 9 reports. */
export interface ProjectPluginCache {
  /** One to 8 path segments under the home folder, each a file name. */
  inHome: readonly string[];
  /** What the report calls it, one line. */
  label: string;
  /** What the report adds before the command that clears it, one line. */
  note: string;
}

/**
 * What a project plugin's module gets from Stim: one per iOS operation or top-level `doctor` call, bound to the project
 * root, and one per `outputUse` or `cleanOutput` call, bound to the folder that holds the output folder.
 */
export interface ProjectPluginHost {
  /** The project root the operation acts on, or the folder that holds the output folder. */
  root: string;
  /** Aborts when the operation or the cleanup pass is cancelled. */
  signal: AbortSignal;
  /**
   * Runs `file`, an absolute path or a bare name on `PATH`, with `args` in `root` and no shell, under the operation's
   * environment (for an output member, the environment of the Stim process running the pass) with `env` added. Resolves with the exit code (null when a signal ended it) and the output for any
   * exit; rejects when the program cannot start, runs longer than `timeoutMs`, or the operation is cancelled.
   */
  exec(
    file: string,
    args: readonly string[],
    options: { timeoutMs: number; env?: Record<string, string> },
  ): Promise<{ code: number | null; stdout: string; stderr: string }>;
}

/** One line of `stim doctor` that a project plugin reports. */
export interface ProjectPluginFinding {
  /**
   * What `stim doctor --json` names the finding by: a lowercase letter, then lowercase letters, digits and hyphens, at
   * most 64 characters, such as `godot-tools`. Stim keeps it only for a plugin it installed with `stim plugin add`,
   * and drops it for a plugin loaded from a directory. Default: none.
   */
  code?: string;
  level: 'note' | 'cost';
  title: string;
  detail: string;
  fix: string | null;
}

type Awaitable<T> = T | Promise<T>;

/** One input of a cached build. Stim walks and hashes it; the module only names it. */
export interface ProjectPluginCacheInput {
  /**
   * The logical name the key uses, unique in the list: 1 to 16 plain segments joined by `/`, each of letters, digits
   * and `.`, `_`, `-`, `+` or `@`, and not `.`, `..` or `@target`. Never a path on this machine. One name may not be a
   * segment prefix of another.
   */
  name: string;
  /** A file or folder: absolute, or relative to the project root. */
  path: string;
  /** A missing path is recorded as absent instead of ending the cache. Default false. */
  optional?: boolean;
  /**
   * For a folder inside the project's git repository: hash only the files git sees, tracked or untracked and not
   * ignored. Stim builds uncached when git lists nothing in the folder. Default false.
   */
  gitVisible?: boolean;
}

/**
 * What `cache` returns: the complete inputs of the build, or why this build is not cached. Stim
 * hashes the inputs, adds its own rows (its schema, the plugin's package, version and integrity, the project type, the
 * Xcode or Android toolchain, and the project root's real path unless `relocatable`), and keys the app in the build
 * cache with the configuration or variant, scheme, simulator and architecture or ABI.
 */
export type ProjectPluginCachePlan =
  | {
      /** 1 to 256 inputs. A missing input that is not optional builds uncached. */
      inputs: readonly ProjectPluginCacheInput[];
      /** Up to 16 files or folders the walk skips, absolute or relative to the root, such as the build's own output. */
      excluded?: readonly string[];
      /**
       * Values that change the build and are not files, such as tool versions: plain JSON values, at most 16 KB. A
       * value JSON would change, such as a Map or a Date, builds uncached. Default none.
       */
      parameters?: Record<string, unknown>;
      /**
       * Up to 32 names of environment variables whose values the build reads. Stim keys their values, with each
       * whole path of the project root replaced by a marker, so the value matches in every worktree. Default none.
       */
      environment?: readonly string[];
      /** True when the built app is the same wherever the project folder is, so other worktrees reuse it. Default false. */
      relocatable?: boolean;
    }
  | { ineligible: string };

/**
 * The iOS build of a project type, as plain functions over plain data. Stim keeps the simulator, the launch, the logs
 * and the build's process: it runs the program `build` returns and reads the app `result` names.
 * Each method can return its data directly or in a Promise. `build` and `result` are required; Stim uses the stated
 * default for any other member the object leaves out.
 */
export interface ProjectPluginIos {
  /** Opt in to Stim's optional Rust compiler cache on the machine that executes the build. */
  compilerCache?: 'sccache';
  /** Why Stim never caches this project's builds. Default: a sentence naming the plugin and the project type. */
  cacheIneligible?: string;
  /**
   * The tool Stim names as running the build, in its progress line and a failed build's report: one line of 1 to 40
   * characters with no surrounding space, such as `godot`. Default: the manifest's `module` path.
   */
  buildTool?: string;
  /**
   * Why the `--scheme` and `--configuration` given cannot build this project; null when they can. Default: null, so
   * every scheme and configuration reaches `build`.
   */
  configurationProblem?(
    scheme: string | undefined,
    configuration: string | null | undefined,
  ): Awaitable<{ message: string; remedy: string } | null>;
  /** The app's bundle id, read before a build; null when the project does not say. Default: null. */
  bundleId?(root: string): Awaitable<string | null>;
  /**
   * Why a build needs a simulator of its own; Stim then refuses a hosted simulator and a build-only run. Default: null,
   * no such need.
   */
  simulator?(root: string): Awaitable<{ reason: string; buildOnly: { message: string; remedy: string } } | null>;
  /** Whether a build compiles on output an earlier build left; undefined when the project cannot tell. Default: undefined. */
  incremental?(root: string, configuration: string | null, env: NodeJS.ProcessEnv): Awaitable<boolean | undefined>;
  /**
   * The build to run in `root` with no shell: `argv[0]` is an absolute path, which may be inside the project.
   * `scheme` is the selected scheme, from `--scheme` or the `ios.scheme` setting, the value `configurationProblem`
   * receives, or undefined for none.
   * `simulator` is the udid of the booted simulator the build runs next to, or null for none.
   * `arch` is the effective simulator artifact architecture, or `all` for a universal simulator app.
   */
  build(input: {
    root: string;
    scheme: string | undefined;
    configuration: string | null;
    simulator: string | null;
    arch: 'arm64' | 'x86_64' | 'all';
    env: NodeJS.ProcessEnv;
  }): Awaitable<{ argv: [string, ...string[]]; env: NodeJS.ProcessEnv }>;
  /** The built `.app` and the failure diagnostics, read from the build's output lines and exit; `error` is a spawn failure. */
  result(run: {
    lines: readonly string[];
    exitCode: number | null;
    error: string | null;
  }): Awaitable<{ app: string | null; diagnostics: string[] }>;
  /**
   * What `stim doctor` reports for a project of this type when it checks iOS, after the top-level `doctor`. Default: no
   * findings. The call, including every `host.exec` it awaits, has the 30-second limit of any member call, so a check
   * that probes tools gives each probe a `timeoutMs` that keeps their sum under it. A call past the limit, or one that
   * throws, reports one finding that the plugin failed its doctor check in place of the plugin's own.
   */
  doctor?(): Awaitable<ProjectPluginFinding[]>;
  /**
   * The inputs of the build `input` describes, the object `build` receives, so Stim can key the app
   * in its build cache; `{ ineligible }` says why this build is not cached. Stim calls it before the build and again
   * after a build it did not find, and stores the app only when both answers hash the same. `simulator` may be null
   * before the simulator boots, so the plan must not depend on it. The call, with every `host.exec` it awaits, has the
   * 30-second member limit; Stim hashes the inputs after it returns, outside the limit. Each call runs in a worker of
   * its own, which runs `createProjectPlugin` again and shares no state with `build`; the limit ends that worker. A call
   * that throws, runs past the limit or returns a wrong shape builds uncached with the reason, and so does a plugin
   * loaded from a directory.
   * Default: no cache, with `cacheIneligible` as the reason.
   */
  cache?(input: Parameters<ProjectPluginIos['build']>[0]): Awaitable<ProjectPluginCachePlan>;
  /** How a build goes to a build machine; only a plugin installed with `stim plugin add` uses it. Default: every build runs here. */
  offload?: ProjectPluginIosOffload;
}

/**
 * How a project type's iOS builds go to a build machine. The machine loads the plugin from its owner's own
 * `stim plugin add` install of the client's package, version and lockfile integrity. `pins` and `payload` are JSON objects: `pins` travel in
 * the machine's offer and in the build request, `payload` only in the build request. On the machine, the host's
 * `root` is a new empty folder for `check` and an offer's `tools`, and the synced project for the build's `project`,
 * `tools`, `source`, `dependencies` and `env`. `plan` and `check` are required; Stim uses the stated default for any other member the
 * object leaves out.
 */
export interface ProjectPluginIosOffload {
  /**
   * What an offloaded build of the project at `root` carries, or why it builds on this machine. `checkout.name` is the
   * folder a project at its repository root builds in on the machine, a plain ASCII file name. `checkout.sibling` is
   * the project's relative path to a second checkout it needs beside it, leading `../` segments then plain names, or
   * null.
   */
  plan(
    root: string,
    env: NodeJS.ProcessEnv,
  ): Awaitable<
    | {
        pins: Record<string, unknown>;
        payload: Record<string, unknown>;
        checkout: { name: string; sibling: string | null };
      }
    | { unsupported: string }
  >;
  /** Why a build machine refuses `pins` and `payload` (null in an offer), as one sentence; null when it accepts them. */
  check(pins: Record<string, unknown>, payload: Record<string, unknown> | null): Awaitable<string | null>;
  /** What the machine lacks of the toolchain `pins` need, each with the commands that install it. Default: nothing. */
  tools?(pins: Record<string, unknown>, env: NodeJS.ProcessEnv): Awaitable<{ reason: string; commands: string[] }[]>;
  /**
   * The machine's own checkout for `pins`, an absolute path, and the commit, 40 hexadecimal digits, that the second
   * checkout at `checkout.sibling` is placed at from it. Required when `plan` gives a sibling. Default: none.
   */
  source?(pins: Record<string, unknown>): Awaitable<{ dir: string; commit: string }>;
  /**
   * Request a frozen JavaScript install from the nearest lockfile before the build. Supply the absolute path of the
   * worker's Bun for a Bun lockfile. Other lockfiles select pnpm, Yarn or npm. Null or absent skips installation.
   */
  dependencies?(pins: Record<string, unknown>): Awaitable<{ bun?: string } | null>;
  /** Why the synced project at `root` cannot build with `payload`, which the build then reports; null when it can. Default: null. */
  project?(
    root: string,
    payload: Record<string, unknown>,
  ): Awaitable<{ code: 'bad-project' | 'bad-request'; message: string } | null>;
  /**
   * The environment the build runs with, from the machine's `env`. `source` is the `dir` of `source`, or null without
   * that member; `sibling` is the placed second checkout, or null. Default: `env`.
   */
  env?(input: {
    root: string;
    payload: Record<string, unknown>;
    env: NodeJS.ProcessEnv;
    source: string | null;
    sibling: string | null;
  }): Awaitable<NodeJS.ProcessEnv>;
}

/**
 * The Android build of a project type, `kinds.project` 3, as plain functions over plain data: the mirror of
 * `ProjectPluginIos`. Stim keeps the emulator, the install, the launch, the logs and the build's process: it runs the
 * program `build` returns and installs the APK `result` names. `build` and `result` are required; Stim uses the stated
 * default for any other member the object leaves out. Each call, with every `host.exec` it awaits, has a 30-second
 * limit.
 */
export interface ProjectPluginAndroid {
  /**
   * The tool Stim names as running the build, in its progress line and a failed build's report: one line of 1 to 40
   * characters with no surrounding space, such as `gradle`. Default: the manifest's `module` path.
   */
  buildTool?: string;
  /**
   * Why the `--variant` given, or the `android.variant` setting, cannot build this project; null when it can. `variant`
   * is null for the default debug build. Default: null, so every variant reaches `build`.
   */
  variantProblem?(variant: string | null): Awaitable<{ message: string; remedy: string } | null>;
  /**
   * The build to run in `root` with no shell: `argv[0]` is an absolute path, which may be inside the project.
   * `variant` is the selected variant, or null for the default debug build; `release` is whether Stim launches it as a
   * release build. `abi` is the emulator's ABI the build only needs to cover, or null for every ABI.
   */
  build(input: {
    root: string;
    variant: string | null;
    release: boolean;
    abi: string | null;
    env: NodeJS.ProcessEnv;
  }): Awaitable<{ argv: [string, ...string[]]; env: NodeJS.ProcessEnv }>;
  /**
   * The built APK, absolute or relative to `root`, and the failure diagnostics, read from the build's output lines and
   * exit; `error` is a spawn failure. Stim installs the APK only after a build that exited with code 0.
   */
  result(run: {
    lines: readonly string[];
    exitCode: number | null;
    error: string | null;
  }): Awaitable<{ apk: string | null; diagnostics: string[] }>;
  /**
   * What `stim doctor` reports for a project of this type when it checks Android, after the top-level `doctor`. Default:
   * no findings. A call past the limit, or one that throws, reports one finding that the plugin failed its doctor check.
   */
  doctor?(): Awaitable<ProjectPluginFinding[]>;
  /**
   * The inputs of the build `input` describes, the object `build` receives, under the rules of `ProjectPluginIos.cache`:
   * called before the build and again after one Stim did not find, within the member limit, and a failure builds
   * uncached with the reason. Default: no cache.
   */
  cache?(input: Parameters<ProjectPluginAndroid['build']>[0]): Awaitable<ProjectPluginCachePlan>;
}

/**
 * What a project plugin's module serves: `ios` when the manifest declares `targets.ios`, `android` when it declares a
 * `targets.android` without `build`, the optional top-level `doctor`, and the optional output members for the folders
 * the manifest's `outputs` declare.
 */
export interface ProjectPluginTargets {
  ios?: ProjectPluginIos;
  android?: ProjectPluginAndroid;
  /**
   * What every `stim doctor` that checks a platform this plugin serves in the project reports, before `ios.doctor`.
   * Default: no findings. Stim never calls it in a built-in project folder or for a machine-access request. It has the
   * 30-second limit and the failure finding of `ios.doctor`, and its host is bound to the project root.
   */
  doctor?(): Awaitable<ProjectPluginFinding[]>;
  /**
   * When each Cargo profile of the output folder `dir` was last used, read from the project's own records: the entry
   * `useRecord` names. Stim calls it only when `dir` holds that entry, merges the times with the profiles' modification
   * times, and keeps the folder when the member fails or returns `unknown`. Default: Stim cannot date the folder and
   * keeps it.
   */
  outputUse?(dir: string): Awaitable<ProjectPluginOutputUse>;
  /**
   * Asks the project's own tool to clean the idle output folder `dir`, which is beside the project's `beside` files;
   * with `dryRun`, lists what it would remove and removes nothing. Stim calls it for a whole delete only: a dry run
   * first, then the clean. Default: Stim keeps the folder whole.
   */
  cleanOutput?(dir: string, options: { dryRun: boolean }): Awaitable<ProjectPluginOutputClean>;
  /**
   * The source checkout outside the project that its builds use, and the build output they leave in it. Stim deletes
   * that output once every registered app that links to the checkout and the checkout itself are idle. Default: the
   * project links to none.
   */
  linkedOutputs?(): Awaitable<ProjectPluginLinkedOutputs>;
}

/**
 * What `linkedOutputs` reports: the absolute path of the `checkout`, and in `dirs` the folders in it, relative to it,
 * that the next build makes again, existing or not. Stim refuses a Cargo `target/`, a dependency tree and a folder git
 * does not ignore. A `checkout` that does not exist counts as no link.
 * `unknown` says why the link cannot be read; the project then counts as linking to every checkout its type links to.
 */
export type ProjectPluginLinkedOutputs = { checkout: string; dirs: string[] } | { unknown: string };

/**
 * What `outputUse` reports: the time in ms of the newest recorded use of each Cargo profile, keyed by its path relative
 * to the folder (`debug`, `aarch64-apple-ios/release`), with `recent`, the reason Stim prints when a recorded use keeps
 * the folder, or why the records cannot be read.
 */
export type ProjectPluginOutputUse = { lastUse: Record<string, number>; recent?: string } | { unknown: string };

/**
 * What `cleanOutput` reports. `ok` removed (or with `dryRun` would remove) the absolute paths in `remove`; `busy` names
 * the locks or leases in `held`; `refused` and `failed` give `error`, and `failed` lists in `remove` what it had already
 * removed. `unsupported` means the tool cannot clean this folder and removed nothing; `unknown` means a clean ended
 * without a report.
 */
export type ProjectPluginOutputClean =
  | {
      status: 'ok' | 'busy' | 'refused' | 'failed';
      remove: string[];
      kept: { path: string; why: string }[];
      held: string[];
      error?: string;
    }
  | { unsupported: string }
  | { unknown: string };

/** The ES module a `kinds.project` 2 manifest names in `module`. */
export interface ProjectPluginModule {
  createProjectPlugin(host: ProjectPluginHost): ProjectPluginTargets | Promise<ProjectPluginTargets>;
}

export interface ProjectContractResult {
  name: string;
  passed: boolean;
  error?: string;
}

export interface ProjectContractOptions {
  /** The plugin directory: an absolute path, or a path resolved from `baseDir`. A package name is not accepted. */
  reference: string;
  baseDir: string;
}

const ID = /^[a-z][a-z0-9-]{0,39}$/;
const NOT_A_FILE_NAME = /[\\/*?[\]{}\p{C}]/u;
const MAX_NAME = 40;
const MAX_MARKERS = 16;

interface ManifestCheck {
  name: string;
  error: string | null;
}

interface ProjectPluginRead {
  version: string;
  package: string;
  kinds: Record<string, unknown>;
  checks: ManifestCheck[];
  project: ProjectPluginManifest | null;
}

function reason(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).split('\n')[0]?.trim() || 'unknown error';
}

function kindsError(kinds: unknown, dir: string): string | null {
  const declaration = `"stimPlugin": { "kinds": { "project": ${PROJECT_API_VERSION} } }`;
  if (!isJsonObject(kinds))
    return `${dir} declares no stimPlugin.kinds in its package.json, so it is not a Stim plugin: a plugin declares ${declaration}`;
  const found = kinds.project;
  if (found === undefined)
    return `${dir} is not a project plugin: its stimPlugin.kinds declares ${Object.keys(kinds).join(', ') || 'no kind'}`;
  return typeof found === 'number' && PROJECT_API_VERSIONS.includes(found)
    ? null
    : `plugin ${dir} speaks project ${String(found)}, this stim speaks ${SPOKEN}${NEWER_INTEGER}`;
}

function idError(id: unknown): string | null {
  return typeof id === 'string' && ID.test(id)
    ? null
    : `stimPlugin.project.id is ${JSON.stringify(id)}; it must be lowercase letters, digits and hyphens, starting with a letter, at most 40 characters`;
}

function nameError(name: unknown): string | null {
  return typeof name === 'string' &&
    name.length > 0 &&
    name.length <= MAX_NAME &&
    name === name.trim() &&
    !/\p{C}/u.test(name)
    ? null
    : `stimPlugin.project.name is ${JSON.stringify(name)}; it must be one line of 1 to ${MAX_NAME} characters with no surrounding space`;
}

function isStrings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

function markersError(markers: unknown): string | null {
  if (!Array.isArray(markers) || markers.length === 0 || markers.length > MAX_MARKERS)
    return `stimPlugin.project.markers must be an array of 1 to ${MAX_MARKERS} file names`;
  const bad = markers.find(
    (marker) =>
      typeof marker !== 'string' || marker === '' || marker === '.' || marker === '..' || NOT_A_FILE_NAME.test(marker),
  );
  return bad === undefined
    ? null
    : `stimPlugin.project.markers holds ${JSON.stringify(bad)}; a marker is the name of a file directly in the project root, with no path separator and no glob character`;
}

const PLACEHOLDER = /\{\w+\}/;

function unknownKey(value: Record<string, unknown>, known: readonly string[]): string | undefined {
  return Object.keys(value).find((key) => !known.includes(key));
}

// @ref LLP 0014#use-fixed-invocations -- the executable is an absolute path or a bare name, never a path into the checkout
function readCommand(
  command: unknown,
  at: string,
  artifact: string | null,
): { command: ProjectPluginCommand } | { error: string } {
  const [executable, ...args] = isStrings(command) ? command : [];
  if (!isStrings(command) || executable === undefined || command.includes(''))
    return {
      error: `${at} must be an array of non-empty strings: the executable, then its arguments`,
    };
  if (
    executable !== executable.trim() ||
    PLACEHOLDER.test(executable) ||
    (!isAbsolute(executable) && /[\\/:]/.test(executable))
  )
    return {
      error: `${at} starts with ${JSON.stringify(executable)}; the executable is an absolute path or a bare command name found on PATH`,
    };
  const last = artifact === null ? '{port}' : '{output}';
  const reserved = args.find((arg) => PLACEHOLDER.test(arg) && arg !== '{root}' && arg !== last);
  if (reserved !== undefined)
    return {
      error: `${at} holds ${JSON.stringify(reserved)}; {root} and ${last} are the only placeholders, each as a whole argument`,
    };
  if (artifact === null) return { command: [executable, ...args] };
  const outputs = args.filter((arg) => arg === '{output}').length;
  return outputs === 1
    ? { command: [executable, ...args] }
    : {
        error: `${at} names {output} as a whole argument ${outputs} times; the build writes its ${artifact} to exactly one {output}`,
      };
}

const NEWER_STIM = '; stim engine update moves to a newer stim that may know it';
const NEWER_INTEGER = ': stim engine update';

/** Whether a manifest problem this reader reports is one a newer Stim may accept: a kind integer, target or field it does not know. */
export function needsNewerStim(problem: string): boolean {
  return problem.endsWith(NEWER_STIM) || problem.endsWith(NEWER_INTEGER);
}

// @ref LLP 0023#frozen-and-experimental-plugin-kinds -- a target field this Stim does not know rejects the manifest
function readTargets(
  targets: unknown,
  version: unknown,
  devServer: boolean,
): { targets?: ProjectPluginManifest['targets'] } | { error: string } {
  const at = 'stimPlugin.project.targets';
  if (targets === undefined) return {};
  if (!isJsonObject(targets)) return { error: `${at} must be an object` };
  const withIos = speaks(version, 2);
  const unknownField = speaks(version, 3)
    ? `, which this stim does not know${NEWER_STIM}`
    : ', which this stim does not know';
  const target = unknownKey(targets, withIos ? ['android', 'ios', 'macos'] : ['android']);
  if (target !== undefined)
    return {
      error: `${at} declares ${JSON.stringify(target)}; ${withIos ? `android, ios and macos are the targets this stim builds${NEWER_STIM}` : 'android is the only target this stim builds'}`,
    };
  const { android, ios } = targets;
  const needs3 = (field: string) => `${at}.${field} needs "stimPlugin": { "kinds": { "project": 3 } }`;
  const iosField = speaks(version, 3) && isJsonObject(ios) ? unknownKey(ios, ['launch']) : undefined;
  if (iosField !== undefined) return { error: `${at}.ios holds ${JSON.stringify(iosField)}${unknownField}` };
  if (!speaks(version, 3) && isJsonObject(ios) && ios.launch !== undefined) return { error: needs3('ios.launch') };
  if (ios !== undefined && (!isJsonObject(ios) || (!speaks(version, 3) && Object.keys(ios).length > 0)))
    return {
      error: `${at}.ios must be an ${speaks(version, 3) ? 'object' : "empty object: the plugin's module builds it"}`,
    };
  const iosLaunch =
    isJsonObject(ios) && ios.launch !== undefined ? readIosLaunch(ios.launch, `${at}.ios.launch`, devServer) : null;
  if (iosLaunch && 'error' in iosLaunch) return iosLaunch;
  const macos = targets.macos === undefined ? null : readMacosTarget(targets.macos, `${at}.macos`);
  if (macos && 'error' in macos) return macos;
  const others = {
    ...(ios === undefined ? {} : { ios: iosLaunch ? { launch: iosLaunch.launch } : {} }),
    ...(macos ? { macos: macos.target } : {}),
  };
  if (android === undefined) return { targets: others };
  const moduleBuilt = speaks(version, 3) && isJsonObject(android) && android.build === undefined;
  if (!isJsonObject(android) || (!moduleBuilt && !isJsonObject(android.build)))
    return {
      error: `${at}.android must be an object with a build object${speaks(version, 3) ? ", or without build for the plugin's module" : ''}`,
    };
  const { build } = android;
  if (!speaks(version, 3) && android.launch !== undefined) return { error: needs3('android.launch') };
  const unknown =
    unknownKey(android, speaks(version, 3) ? ['build', 'launch'] : ['build']) ??
    (isJsonObject(build) ? unknownKey(build, ['debug', 'release', 'output']) : undefined);
  if (unknown !== undefined)
    return {
      error: `${at}.android holds ${JSON.stringify(unknown)}${unknownField}`,
    };
  const androidLaunch =
    android.launch === undefined ? null : readAndroidLaunch(android.launch, `${at}.android.launch`, devServer);
  if (androidLaunch && 'error' in androidLaunch) return androidLaunch;
  if (!isJsonObject(build))
    return { targets: { android: androidLaunch ? { launch: androidLaunch.launch } : {}, ...others } };
  if (build.output !== 'apk')
    return {
      error: `${at}.android.build.output is ${JSON.stringify(build.output)}; it must be "apk"`,
    };
  const debug = readCommand(build.debug, `${at}.android.build.debug`, 'APK');
  if ('error' in debug) return debug;
  const release = build.release === undefined ? null : readCommand(build.release, `${at}.android.build.release`, 'APK');
  if (release && 'error' in release) return release;
  return {
    targets: {
      android: {
        ...(androidLaunch ? { launch: androidLaunch.launch } : {}),
        build: {
          debug: debug.command,
          ...(release ? { release: release.command } : {}),
          output: 'apk',
        },
      },
      ...others,
    },
  };
}

const MAX_LAUNCH_VALUES = 16;
const MAX_LAUNCH_VALUE = 256;
const EXTRA_NAME = /^[A-Za-z_][A-Za-z0-9_.]*$/;

export function isLaunchExtraName(name: string): boolean {
  return EXTRA_NAME.test(name) && name.length <= MAX_LAUNCH_VALUE;
}

// @ref LLP 0023#project-plugin-launch-data -- a launch value is passed as written; {name} stays reserved for values Stim computes
function readLaunchValue(
  value: unknown,
  at: string,
  filled: readonly string[] = [],
): { value: string } | { error: string } {
  if (typeof value !== 'string' || value.length > MAX_LAUNCH_VALUE || /\p{Cc}/u.test(value))
    return { error: `${at} must be a string of at most ${MAX_LAUNCH_VALUE} characters with no control character` };
  const placeholder = value.match(/\{\w+\}/g)?.find((found) => !filled.includes(found));
  return placeholder === undefined
    ? { value }
    : { error: `${at} holds ${placeholder}, a placeholder this stim does not fill there${NEWER_STIM}` };
}

function launchKeyError(launch: Record<string, unknown>, at: string, known: readonly string[]): string | null {
  const unknown = unknownKey(launch, known);
  return unknown === undefined
    ? null
    : `${at} holds ${JSON.stringify(unknown)}, which this stim does not know${NEWER_STIM}`;
}

const DEV_SERVER_URL = '{devServerUrl}';

/** `value` with every `{devServerUrl}` replaced by the URL of the dev server on `port` of this machine. */
export function fillDevServerUrl(value: string, port: number): string {
  return value.replaceAll(DEV_SERVER_URL, `http://localhost:${port}`);
}

function devServerFieldError(launch: Record<string, unknown>, field: string, at: string, devServer: boolean) {
  return launch[field] !== undefined && !devServer
    ? `${at}.${field} needs stimPlugin.project.devServer, the dev server whose URL it passes`
    : null;
}

function readArguments(args: unknown, at: string, filled: readonly string[]): { values: string[] } | { error: string } {
  if (!Array.isArray(args) || args.length > MAX_LAUNCH_VALUES)
    return { error: `${at} must be an array of at most ${MAX_LAUNCH_VALUES} strings` };
  const values: string[] = [];
  for (const [index, arg] of args.entries()) {
    const read = readLaunchValue(arg, `${at}[${index}]`, filled);
    if ('error' in read) return read;
    values.push(read.value);
  }
  return { values };
}

function readIosLaunch(
  launch: unknown,
  at: string,
  devServer: boolean,
): { launch: ProjectPluginIosLaunch } | { error: string } {
  if (!isJsonObject(launch)) return { error: `${at} must be an object` };
  const problem =
    launchKeyError(launch, at, ['arguments', 'devServerArguments']) ??
    devServerFieldError(launch, 'devServerArguments', at, devServer);
  if (problem) return { error: problem };
  const read: ProjectPluginIosLaunch = {};
  for (const field of ['arguments', 'devServerArguments'] as const) {
    if (launch[field] === undefined) continue;
    const args = readArguments(launch[field], `${at}.${field}`, field === 'arguments' ? [] : [DEV_SERVER_URL]);
    if ('error' in args) return args;
    read[field] = args.values;
  }
  return { launch: read };
}

function readExtras(
  extras: unknown,
  at: string,
  filled: readonly string[],
): { extras: Record<string, string> } | { error: string } {
  const entries = isJsonObject(extras) ? Object.entries(extras) : null;
  if (!entries || entries.length > MAX_LAUNCH_VALUES)
    return { error: `${at} must be an object of at most ${MAX_LAUNCH_VALUES} extras` };
  const badName = entries.find(([name]) => !isLaunchExtraName(name))?.[0];
  if (badName !== undefined)
    return {
      error: `${at} holds ${JSON.stringify(badName)}; an extra's name matches [A-Za-z_][A-Za-z0-9_.]* and is at most ${MAX_LAUNCH_VALUE} characters`,
    };
  const values: [string, string][] = [];
  for (const [name, value] of entries) {
    const read = readLaunchValue(value, `${at}.${name}`, filled);
    if ('error' in read) return read;
    values.push([name, read.value]);
  }
  return { extras: Object.fromEntries(values) };
}

function readAndroidLaunch(
  launch: unknown,
  at: string,
  devServer: boolean,
): { launch: ProjectPluginAndroidLaunch } | { error: string } {
  if (!isJsonObject(launch)) return { error: `${at} must be an object` };
  const problem =
    launchKeyError(launch, at, ['extras', 'devServerExtras']) ??
    devServerFieldError(launch, 'devServerExtras', at, devServer);
  if (problem) return { error: problem };
  const read: ProjectPluginAndroidLaunch = {};
  for (const field of ['extras', 'devServerExtras'] as const) {
    if (launch[field] === undefined) continue;
    const extras = readExtras(launch[field], `${at}.${field}`, field === 'extras' ? [] : [DEV_SERVER_URL]);
    if ('error' in extras) return extras;
    read[field] = extras.extras;
  }
  const both = Object.keys(read.devServerExtras ?? {}).find((name) => Object.hasOwn(read.extras ?? {}, name));
  return both === undefined
    ? { launch: read }
    : { error: `${at} names the extra ${JSON.stringify(both)} in both extras and devServerExtras` };
}

const MAX_DEV_SERVER_ENV = 8;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const READY_PATH = /^\/[\x21-\x7e]{0,255}$/;

// @ref LLP 0023#project-plugin-dev-server -- the dev server is manifest data, so status, stop and the daemon need no plugin code
function readDevServer(
  devServer: unknown,
  version: unknown,
): { devServer: ProjectPluginDevServer } | { error: string } {
  const at = 'stimPlugin.project.devServer';
  if (!speaks(version, 3)) return { error: `${at} needs "stimPlugin": { "kinds": { "project": 3 } }` };
  if (!isJsonObject(devServer)) return { error: `${at} must be an object with command and ready` };
  const unknown = unknownKey(devServer, ['command', 'env', 'ready']);
  if (unknown !== undefined)
    return { error: `${at} holds ${JSON.stringify(unknown)}, which this stim does not know${NEWER_STIM}` };
  const command = readCommand(devServer.command, `${at}.command`, null);
  if ('error' in command) return command;
  const { ready, env } = devServer;
  if (!isJsonObject(ready)) return { error: `${at}.ready must be an object with path` };
  const readyField = unknownKey(ready, ['path']);
  if (readyField !== undefined)
    return { error: `${at}.ready holds ${JSON.stringify(readyField)}, which this stim does not know${NEWER_STIM}` };
  if (typeof ready.path !== 'string' || !READY_PATH.test(ready.path))
    return {
      error: `${at}.ready.path is ${JSON.stringify(ready.path)}; it starts with / and is at most 256 printable characters with no space`,
    };
  if (env === undefined) return { devServer: { command: command.command, ready: { path: ready.path } } };
  const entries = isJsonObject(env) ? Object.entries(env) : null;
  if (!entries || entries.length > MAX_DEV_SERVER_ENV)
    return { error: `${at}.env must be an object of at most ${MAX_DEV_SERVER_ENV} variables` };
  const values: [string, string][] = [];
  for (const [name, value] of entries) {
    if (!ENV_NAME.test(name))
      return { error: `${at}.env holds ${JSON.stringify(name)}; a variable name matches [A-Za-z_][A-Za-z0-9_]*` };
    const read = readLaunchValue(value, `${at}.env.${name}`, ['{port}', DEV_SERVER_URL]);
    if ('error' in read) return read;
    values.push([name, read.value]);
  }
  return { devServer: { command: command.command, env: Object.fromEntries(values), ready: { path: ready.path } } };
}

// @ref LLP 0014#use-fixed-invocations -- a macOS target is a declared command under the Android rules, writing one .app
function readMacosTarget(macos: unknown, at: string): { target: ProjectPluginMacosTarget } | { error: string } {
  if (!isJsonObject(macos) || !isJsonObject(macos.build))
    return { error: `${at} must be an object with a build object` };
  const { build } = macos;
  const unknown = unknownKey(macos, ['build', 'resources']) ?? unknownKey(build, ['debug', 'release', 'output']);
  if (unknown !== undefined)
    return { error: `${at} holds ${JSON.stringify(unknown)}, which this stim does not know${NEWER_STIM}` };
  if (build.output !== 'app')
    return { error: `${at}.build.output is ${JSON.stringify(build.output)}; it must be "app"` };
  const debug = readCommand(build.debug, `${at}.build.debug`, 'app bundle');
  if ('error' in debug) return debug;
  const release = build.release === undefined ? null : readCommand(build.release, `${at}.build.release`, 'app bundle');
  if (release && 'error' in release) return release;
  const { resources } = macos;
  const files: Record<string, string> = {};
  if (resources !== undefined) {
    const entries = isJsonObject(resources) ? Object.entries(resources) : [];
    if (entries.length === 0 || entries.length > 4)
      return { error: `${at}.resources must be an object of 1 to 4 files` };
    const folded = new Set<string>();
    for (const [name, text] of entries) {
      if (!MODULE_SEGMENT.test(name) || typeof text !== 'string' || text.length > 4096)
        return {
          error: `${at}.resources holds ${JSON.stringify(name)}; each key is a plain file name and each value a string of at most 4096 characters`,
        };
      const key = name.normalize('NFC').toLowerCase();
      if (folded.has(key))
        return {
          error: `${at}.resources holds ${JSON.stringify(name)} and another name that differs only in case or Unicode form; macOS folders treat them as one file`,
        };
      folded.add(key);
      files[name] = text;
    }
  }
  return {
    target: {
      build: { debug: debug.command, ...(release ? { release: release.command } : {}), output: 'app' },
      ...(resources === undefined ? {} : { resources: files }),
    },
  };
}

const MODULE_SEGMENT = /^(?!\.\.?$)[^\\/:*?"<>|\p{C}]+$/u;

// @ref LLP 0023#frozen-and-experimental-plugin-kinds -- module is a relative path of plain segments, which targets.ios and a module-built targets.android need
function moduleError(module: unknown, builtBy: 'ios' | 'android' | null): string | null {
  const at = 'stimPlugin.project.module';
  if (module === undefined)
    return builtBy === 'ios'
      ? `${at} is missing; stimPlugin.project.targets.ios is built by the module it names`
      : builtBy === 'android'
        ? `${at} is missing; stimPlugin.project.targets.android without build is built by the module it names`
        : null;
  return typeof module === 'string' && module.split('/').every((segment) => MODULE_SEGMENT.test(segment))
    ? null
    : `${at} is ${JSON.stringify(module)}; it must be a relative path inside the plugin directory, with plain names separated by /`;
}

const fileName = (value: unknown): value is string =>
  typeof value === 'string' && value !== '' && value !== '.' && value !== '..' && !NOT_A_FILE_NAME.test(value);

const oneLine = (value: unknown, min: number, max: number): value is string =>
  typeof value === 'string' &&
  value.length >= min &&
  value.length <= max &&
  value === value.trim() &&
  !/\p{C}/u.test(value);

function namesError(value: unknown, at: string, min: number, max: number): string | null {
  return Array.isArray(value) && value.length >= min && value.length <= max && value.every(fileName)
    ? null
    : `${at} must be an array of ${min} to ${max} file names, each with no path separator and no glob character`;
}

const OUTPUT_KEYS = [
  'dir',
  'beside',
  'deletedWhole',
  'notCopied',
  'ownedEntries',
  'keptFiles',
  'unenteredDirs',
  'notProfiles',
  'useRecord',
];
const MAX_DECLARED = 8;
const MAX_NAMES = 32;
const MAX_HEADROOM_GB = 1024;

function outputError(output: unknown, at: string, strict = false): string | null {
  if (!isJsonObject(output)) return `${at} must be an object`;
  const unknown = unknownKey(output, OUTPUT_KEYS);
  if (unknown !== undefined)
    return `${at} holds ${JSON.stringify(unknown)}, which this stim does not know${strict ? NEWER_STIM : ''}`;
  if (!fileName(output.dir)) return `${at}.dir must be the name of a folder directly in the project root`;
  const lists = ['ownedEntries', 'keptFiles', 'unenteredDirs', 'notProfiles'] as const;
  return (
    // @ref LLP 0023#project-plugin-manifest-data -- an empty beside list would claim every folder of that name
    namesError(output.beside, `${at}.beside`, 1, MAX_MARKERS) ??
    (output.deletedWhole === undefined || typeof output.deletedWhole === 'boolean'
      ? null
      : `${at}.deletedWhole must be true or false`) ??
    (output.notCopied === undefined || oneLine(output.notCopied, 1, 200)
      ? null
      : `${at}.notCopied must be one line of 1 to 200 characters`) ??
    lists
      .map((key) => (output[key] === undefined ? null : namesError(output[key], `${at}.${key}`, 0, MAX_NAMES)))
      .find((error) => error !== null) ??
    (output.useRecord === undefined || fileName(output.useRecord) ? null : `${at}.useRecord must be a file name`)
  );
}

function cacheError(cache: unknown, at: string, strict = false): string | null {
  if (!isJsonObject(cache)) return `${at} must be an object`;
  const unknown = unknownKey(cache, ['inHome', 'label', 'note']);
  if (unknown !== undefined)
    return `${at} holds ${JSON.stringify(unknown)}, which this stim does not know${strict ? NEWER_STIM : ''}`;
  return (
    namesError(cache.inHome, `${at}.inHome`, 1, MAX_DECLARED) ??
    (oneLine(cache.label, 1, 80) ? null : `${at}.label must be one line of 1 to 80 characters`) ??
    (oneLine(cache.note, 0, 120) ? null : `${at}.note must be one line of at most 120 characters`)
  );
}

function headroomError(headroom: unknown, at: string, strict = false): string | null {
  if (!isJsonObject(headroom)) return `${at} must be an object`;
  const unknown = unknownKey(headroom, ['ios', 'android']);
  if (unknown !== undefined)
    return `${at} declares ${JSON.stringify(unknown)}; ios and android are the platforms${strict ? NEWER_STIM : ''}`;
  const bad = Object.entries(headroom).find(
    ([, gb]) => typeof gb !== 'number' || !Number.isFinite(gb) || gb <= 0 || gb > MAX_HEADROOM_GB,
  );
  return bad ? `${at}.${bad[0]} must be a number of GB above 0 and at most ${MAX_HEADROOM_GB}` : null;
}

// @ref LLP 0023#project-plugin-manifest-data -- outputs, caches and headroomGb are kinds.project 2 data, read without the module
function projectDataError(block: Record<string, unknown>, version: unknown): string | null {
  const keys = (['outputs', 'caches', 'headroomGb'] as const).filter((key) => block[key] !== undefined);
  if (!keys.length) return null;
  if (!speaks(version, 2)) return `stimPlugin.project.${keys[0]} needs "stimPlugin": { "kinds": { "project": 2 } }`;
  const strict = speaks(version, 3);
  return (
    (block.outputs === undefined
      ? null
      : listError(block.outputs, 'stimPlugin.project.outputs', (entry, at) => outputError(entry, at, strict))) ??
    (block.caches === undefined
      ? null
      : listError(block.caches, 'stimPlugin.project.caches', (entry, at) => cacheError(entry, at, strict))) ??
    (block.headroomGb === undefined ? null : headroomError(block.headroomGb, 'stimPlugin.project.headroomGb', strict))
  );
}

const BLOCK_KEYS = [
  'id',
  'name',
  'markers',
  'module',
  'targets',
  'outputs',
  'caches',
  'headroomGb',
  'packageDependencies',
  'ownedDirs',
  'devServer',
  'deviceLogErrors',
];

// @ref LLP 0023#frozen-and-experimental-plugin-kinds -- under kinds.project 3 a key of the block this Stim does not know rejects the manifest
function blockKeyError(block: Record<string, unknown>, version: unknown): string | null {
  if (!speaks(version, 3)) return null;
  const unknown = unknownKey(block, BLOCK_KEYS);
  return unknown === undefined
    ? null
    : `stimPlugin.project holds ${JSON.stringify(unknown)}, which this stim does not know${NEWER_STIM}`;
}

const MAX_ERROR_PATTERNS = 8;
const MAX_ERROR_PATTERN = 256;

// @ref LLP 0023#project-plugin-device-log-errors -- kinds.project 3 data that marks device log lines as app errors
function readDeviceLogErrors(
  value: unknown,
  version: unknown,
): { deviceLogErrors: ProjectPluginDeviceLogErrors } | { error: string } {
  const at = 'stimPlugin.project.deviceLogErrors';
  if (!speaks(version, 3)) return { error: `${at} needs "stimPlugin": { "kinds": { "project": 3 } }` };
  if (!isJsonObject(value)) return { error: `${at} must be an object with patterns` };
  const unknown = unknownKey(value, ['patterns', 'level']);
  if (unknown !== undefined)
    return { error: `${at} holds ${JSON.stringify(unknown)}, which this stim does not know${NEWER_STIM}` };
  const { patterns, level } = value;
  if (
    !isStrings(patterns) ||
    patterns.length < 1 ||
    patterns.length > MAX_ERROR_PATTERNS ||
    patterns.some((pattern) => pattern === '' || pattern.length > MAX_ERROR_PATTERN)
  )
    return {
      error: `${at}.patterns must be an array of 1 to ${MAX_ERROR_PATTERNS} regular expressions of 1 to ${MAX_ERROR_PATTERN} characters`,
    };
  for (const pattern of patterns) {
    try {
      RegExp(pattern);
    } catch (error) {
      return {
        error: `${at}.patterns holds ${JSON.stringify(pattern)}, which is not a regular expression: ${reason(error)}`,
      };
    }
  }
  if (level !== undefined && level !== 'error' && level !== 'fatal')
    return { error: `${at}.level is ${JSON.stringify(level)}; it must be "error" or "fatal"` };
  return { deviceLogErrors: { patterns, ...(level === undefined ? {} : { level }) } };
}

const MAX_PACKAGE_DEPENDENCIES = 8;
const MAX_OWNED_DIRS = 4;
const NPM_NAME = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;

const isPackageName = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= 214 && NPM_NAME.test(value);

// @ref LLP 0023#project-plugin-detection -- packageDependencies and ownedDirs are kinds.project 3 data, read without the module
function detectionError(block: Record<string, unknown>, version: unknown): string | null {
  const keys = (['packageDependencies', 'ownedDirs'] as const).filter((key) => block[key] !== undefined);
  if (!keys.length) return null;
  if (!speaks(version, 3)) return `stimPlugin.project.${keys[0]} needs "stimPlugin": { "kinds": { "project": 3 } }`;
  const { packageDependencies, ownedDirs } = block;
  if (
    packageDependencies !== undefined &&
    !(
      Array.isArray(packageDependencies) &&
      packageDependencies.length >= 1 &&
      packageDependencies.length <= MAX_PACKAGE_DEPENDENCIES &&
      packageDependencies.every(isPackageName)
    )
  )
    return `stimPlugin.project.packageDependencies must be an array of 1 to ${MAX_PACKAGE_DEPENDENCIES} npm package names`;
  return ownedDirs === undefined ? null : namesError(ownedDirs, 'stimPlugin.project.ownedDirs', 1, MAX_OWNED_DIRS);
}

function listError(value: unknown, at: string, check: (entry: unknown, at: string) => string | null): string | null {
  if (!Array.isArray(value) || value.length > MAX_DECLARED) return `${at} must be an array of at most ${MAX_DECLARED}`;
  return value.map((entry, index) => check(entry, `${at}[${index}]`)).find((error) => error !== null) ?? null;
}

const isOutputs = (value: unknown): value is ProjectPluginOutput[] => listError(value, '', outputError) === null;
const isCaches = (value: unknown): value is ProjectPluginCache[] => listError(value, '', cacheError) === null;
const isHeadroom = (value: unknown): value is NonNullable<ProjectPluginManifest['headroomGb']> =>
  headroomError(value, '') === null;
const isPackageNames = (value: unknown): value is string[] => Array.isArray(value) && value.every(isPackageName);

/**
 * The file `module` names in the plugin directory `dir`, both resolved through symbolic links, or why it is not a file
 * inside that directory.
 */
export function containedModule(dir: string, module: string): { file: string } | { error: string } {
  let base: string;
  let file: string;
  try {
    base = realpathSync(dir);
    file = realpathSync(join(base, module));
  } catch (error) {
    return { error: `its module ${module} cannot be read: ${reason(error)}` };
  }
  const inside = relative(base, file);
  if (inside === '' || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside))
    return {
      error: `its module ${module} resolves to ${file}, outside the plugin directory ${base}`,
    };
  return statSync(file).isFile() ? { file } : { error: `its module ${module} is not a file` };
}

// @ref LLP 0023#frozen-and-experimental-plugin-kinds -- the manifest is read, no module is resolved or imported
export function readProjectPlugin(dir: string, reserved: ReadonlyMap<string, string>): ProjectPluginRead {
  const failed = (error: string): ProjectPluginRead => ({
    version: '',
    package: basename(dir),
    kinds: {},
    checks: [{ name: 'package.json is a JSON object', error }],
    project: null,
  });
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  } catch (error) {
    return failed(
      error instanceof SyntaxError
        ? `${join(dir, 'package.json')} is not valid JSON: ${reason(error)}`
        : `${dir} has no readable package.json: ${reason(error)}`,
    );
  }
  if (!isJsonObject(manifest)) return failed(`${join(dir, 'package.json')} is not a JSON object`);
  const plugin = isJsonObject(manifest.stimPlugin) ? manifest.stimPlugin : {};
  const block = isJsonObject(plugin.project) ? plugin.project : null;
  const version = isJsonObject(plugin.kinds) ? plugin.kinds.project : undefined;
  const declared = readTargets(block?.targets, version, block?.devServer !== undefined);
  const devServer = block?.devServer === undefined ? null : readDevServer(block.devServer, version);
  const deviceLogErrors =
    block?.deviceLogErrors === undefined ? null : readDeviceLogErrors(block.deviceLogErrors, version);
  const ios = 'targets' in declared && declared.targets?.ios !== undefined;
  const androidModule =
    'targets' in declared && declared.targets?.android !== undefined && declared.targets.android.build === undefined;
  const holder = block && typeof block.id === 'string' ? reserved.get(block.id) : undefined;
  const checks: ManifestCheck[] = [
    { name: 'package.json is a JSON object', error: null },
    {
      name: `stimPlugin.kinds declares project ${PROJECT_API_VERSIONS.slice(0, -1).join(', ')} or ${PROJECT_API_VERSION}`,
      error: kindsError(plugin.kinds, dir),
    },
    {
      name: 'stimPlugin.project is an object',
      error: block ? null : 'stimPlugin.project must be an object with id, name and markers',
    },
    ...(block
      ? [
          ...(speaks(version, 3)
            ? [{ name: 'stimPlugin.project holds only keys this stim knows', error: blockKeyError(block, version) }]
            : []),
          {
            name: 'stimPlugin.project.id is a lowercase id',
            error: idError(block.id),
          },
          {
            name: 'stimPlugin.project.id is not taken',
            error: holder ? `stimPlugin.project.id ${JSON.stringify(block.id)} is the id of ${holder}` : null,
          },
          {
            name: 'stimPlugin.project.name is one printable line',
            error: nameError(block.name),
          },
          {
            name: 'stimPlugin.project.markers are file names',
            error: markersError(block.markers),
          },
          ...(block.targets === undefined
            ? []
            : [
                {
                  name: 'stimPlugin.project.targets declares builds Stim can run',
                  error: 'error' in declared ? declared.error : null,
                },
              ]),
          ...(['outputs', 'caches', 'headroomGb'].some((key) => block[key] !== undefined)
            ? [
                {
                  name: 'stimPlugin.project outputs, caches and headroomGb are well formed',
                  error: projectDataError(block, version),
                },
              ]
            : []),
          ...(['packageDependencies', 'ownedDirs'].some((key) => block[key] !== undefined)
            ? [
                {
                  name: 'stimPlugin.project packageDependencies and ownedDirs are well formed',
                  error: detectionError(block, version),
                },
              ]
            : []),
          ...(devServer
            ? [
                {
                  name: 'stimPlugin.project.devServer is a dev server Stim can run',
                  error: 'error' in devServer ? devServer.error : null,
                },
              ]
            : []),
          ...(deviceLogErrors
            ? [
                {
                  name: 'stimPlugin.project.deviceLogErrors are patterns Stim can match',
                  error: 'error' in deviceLogErrors ? deviceLogErrors.error : null,
                },
              ]
            : []),
          ...(speaks(version, 2) && (ios || androidModule || block.module !== undefined)
            ? [
                {
                  name: 'stimPlugin.project.module names a module in the plugin directory',
                  error: moduleError(block.module, ios ? 'ios' : androidModule ? 'android' : null),
                },
              ]
            : []),
        ]
      : []),
  ];
  const { id, name, markers, module, outputs, caches, headroomGb, packageDependencies, ownedDirs } = block ?? {};
  const accepted =
    checks.every((check) => check.error === null) &&
    typeof id === 'string' &&
    typeof name === 'string' &&
    isStrings(markers);
  return {
    version: typeof manifest.version === 'string' ? manifest.version : '',
    package: typeof manifest.name === 'string' && manifest.name.trim() ? manifest.name.trim() : basename(dir),
    kinds: isJsonObject(plugin.kinds) ? plugin.kinds : {},
    checks,
    project: accepted
      ? {
          id,
          name,
          markers,
          ...(speaks(version, 2) && typeof module === 'string' ? { module } : {}),
          ...(isPackageNames(packageDependencies) ? { packageDependencies } : {}),
          ...(isStrings(ownedDirs) ? { ownedDirs } : {}),
          ...('targets' in declared && declared.targets ? { targets: declared.targets } : {}),
          ...(isOutputs(outputs) ? { outputs } : {}),
          ...(isCaches(caches) ? { caches } : {}),
          ...(isHeadroom(headroomGb) ? { headroomGb } : {}),
          ...(devServer && 'devServer' in devServer ? { devServer: devServer.devServer } : {}),
          ...(deviceLogErrors && 'deviceLogErrors' in deviceLogErrors
            ? { deviceLogErrors: deviceLogErrors.deviceLogErrors }
            : {}),
        }
      : null,
  };
}

// @ref LLP 0023#project-plugin-detection -- every marker is a file, and the package.json declares one of packageDependencies
/** Whether `root` is a project root of the type: it holds every marker as a file, and declares a package it names. */
export function holdsMarkers(
  root: string,
  project: Pick<ProjectPluginManifest, 'markers' | 'packageDependencies'>,
): boolean {
  const markers = project.markers.every((marker) => {
    try {
      return statSync(join(root, marker)).isFile();
    } catch {
      return false;
    }
  });
  return markers && (project.packageDependencies === undefined || declaresPackage(root, project.packageDependencies));
}

/** Whether the package.json in `root`, read as JSON, declares one of `names` in its dependencies; false when unreadable. */
export function declaresPackage(root: string, names: readonly string[]): boolean {
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  } catch {
    return false;
  }
  if (!isJsonObject(manifest)) return false;
  return (['dependencies', 'devDependencies', 'peerDependencies'] as const).some((field) => {
    const declared = manifest[field];
    return isJsonObject(declared) && names.some((name) => Object.hasOwn(declared, name));
  });
}

/**
 * Checks a project plugin's package.json: the kind integer, and the id, name, marker, target and module rules of
 * `stimPlugin.project`, and that `module` names a file inside the plugin directory. It reads files only: it imports
 * no module and runs no declared command.
 */
export async function runProjectContract(options: ProjectContractOptions): Promise<ProjectContractResult[]> {
  const { reference, baseDir } = options;
  if (!isAbsolute(reference) && !reference.startsWith('.'))
    return [
      {
        name: 'the reference is a plugin directory',
        passed: false,
        error: `${reference} is not a path: the contract check reads a project plugin from its directory`,
      },
    ];
  const { bundledProjectIds } = await import('./integrations/projects.ts');
  const dir = resolve(baseDir, reference);
  const read = readProjectPlugin(dir, bundledProjectIds());
  const module = read.project?.module;
  const found = module === undefined ? null : containedModule(dir, module);
  return [
    ...read.checks,
    ...(found
      ? [
          {
            name: 'stimPlugin.project.module is a file inside the plugin directory',
            error: 'error' in found ? found.error : null,
          },
        ]
      : []),
  ].map(({ name, error }) => (error === null ? { name, passed: true } : { name, passed: false, error }));
}
