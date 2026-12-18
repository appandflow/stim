import type {
  BuildPlanPayload,
  GcReportPartial,
  MacosBuildPlanPayload,
  MacosBuild,
  WindowsPlanReport,
  WindowsBuild,
  LinuxPlanReport,
  LinuxBuild,
  NdjsonRecord,
  SettingsPayload,
  SettingScope,
  SettingWriteResult,
  StatsReport,
} from '@stim-cli/core/state';
import type { AndroidBuildFacts, AndroidBuildOptions } from '../commands/android/build.ts';
import type { MacosBuildFacts, MacosBuildOptions } from '../commands/macos-build.ts';
import type { IosBuildFacts, IosBuildOptions } from '../commands/ios/build.ts';
import type { StopResult } from '../commands/stop.ts';
import type { WebFacts } from '../commands/web.ts';
import type { AndroidFacts, IosFacts, LaunchStatus } from '../engine/build-facts.ts';
import type { DoctorReport } from '../commands/doctor.ts';
import type { RemoteListing } from '../commands/remote.ts';
import type { GcPayload, GcReadOptions } from '../commands/gc.ts';
import type { ReloadFacts, ReloadPlatform } from '../commands/reload.ts';
import type { StartFacts } from '../stimd/metro/start-facts.ts';
import type { DeviceToolRequest, LogLevel, LogSource, PlatformRunOptions } from '@stim-cli/core/protocol';

export type StimPlatform = 'ios' | 'android' | 'macos' | 'windows' | 'linux' | 'web';

export interface StimProgress {
  stream: 'stdout' | 'stderr';
  message: string;
}

export interface StimOptions {
  /** Absolute or relative path to the app directory, resolved once when creating the client. */
  projectRoot: string;
  /** Absolute Stim state directory. Omit to use STIM_HOME from `env` or the default home. */
  home?: string;
  /** Environment Stim reads its settings overrides from and passes to its child processes. Defaults to the caller's `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Absolute native artifact cache directory. Its coordinating home must be shared by all writers. */
  buildCacheDir?: string;
  /**
   * Receives output chunks without writing to the importing process's terminal.
   * An exception cancels the operation and rejects it with that exception.
   */
  onProgress?: (event: StimProgress) => void;
  /**
   * @internal For Stim Desktop and stim-server; not part of the `stim` API and may change in any release. `command` (the default) applies the matching CLI command's policy before an operation runs: `start`, `build` and
   * `run` refuse while a removed or leftover-off setting is present and make sure the home's daemon runs; `gc` and
   * `collectGarbage` take the same refusals. The daemon's passes never run in the calling process. `none` skips it, for
   * a caller that already runs inside a Stim resident process such as stim-server.
   */
  admission?: 'command' | 'none';
}

/**
 * The options of `createStim` as an engine of any Stim build receives them through `runOp`, with the cache directory
 * under its wire name.
 */
export type EngineOptions = Omit<StimOptions, 'buildCacheDir'> & { buildCache?: string; lexicalProjectPath?: string };

type RunSelectors = PlatformRunOptions extends infer Options
  ? Options extends { wait?: unknown }
    ? Omit<Options, 'wait'> & {
        /** iOS and Android: seconds to wait for an owned-device slot or a physical device's lease; `false` does not wait. */
        waitSeconds?: number | false;
      }
    : Options
  : never;

interface RunExtras {
  /**
   * iOS and Android: install and launch the app the last `build` with the same scheme and configuration or variant
   * recorded in this workspace, without fingerprinting, building or replacing its JS. Refuses with
   * STIM_NO_RECORDED_BUILD when there is none. Not part of the private Desktop transport.
   */
  recordedBuild?: boolean;
  /**
   * iOS and Android: start the app from clean state on the workspace's owned local simulator or emulator. Before install,
   * uninstall every other user app and clear the kept app's data: on iOS its defaults and data container, then the
   * simulator keychain; on Android `pm clear`. Applies whether or not the install is skipped. `stim ci run` always sets
   * it. A run placed on another machine or on EAS is not cleaned. Refused with a physical device.
   */
  cleanAppState?: boolean;
  signal?: AbortSignal;
}

export type StimRunOptions = RunSelectors & RunExtras;

/** The run options as an engine of any Stim build receives them. */
export type EngineRunOptions = PlatformRunOptions & RunExtras;

export type StimRunResult =
  | { platform: 'ios'; facts: IosFacts }
  | { platform: 'android'; facts: AndroidFacts }
  | {
      platform: 'macos';
      facts: {
        product: string;
        bundle: string;
        bundleId: string;
        executable: string;
        pid: number | null;
        launched: LaunchStatus;
        build: MacosBuild;
        logs: { dir: string };
      };
    }
  | {
      platform: 'windows';
      facts: {
        product: string;
        appDir: string;
        executable: string;
        pid: number | null;
        launched: LaunchStatus;
        build: WindowsBuild;
        logs: { dir: string };
      };
    }
  | {
      platform: 'linux';
      facts: {
        product: string;
        appDir: string;
        executable: string;
        pid: number | null;
        launched: LaunchStatus;
        build: LinuxBuild;
        logs: { dir: string };
      };
    }
  | { platform: 'web'; facts: WebFacts };

export type StimBuildOptions = (
  | (IosBuildOptions & { platform: 'ios' })
  | (AndroidBuildOptions & { platform: 'android' })
  | (MacosBuildOptions & { platform: 'macos' })
) & { signal?: AbortSignal };

export type StimBuildResult =
  | { platform: 'ios'; facts: IosBuildFacts }
  | { platform: 'android'; facts: AndroidBuildFacts }
  | { platform: 'macos'; facts: MacosBuildFacts };

export interface StimStopOptions {
  slot?: string;
  signal?: AbortSignal;
  /** Runs once with the resolved workspace before teardown; throwing refuses the operation. */
  beforeStop?: (workspace: string) => void;
}

export type StimStopResult = StopResult;

export interface StimStartOptions {
  remote?: boolean;
  resetCache?: boolean;
  waitSeconds?: number;
  signal?: AbortSignal;
  /**
   * Runs once with the resolved app before usage recording or startup, and after admission (see
   * `StimOptions.admission`); throwing refuses the operation.
   */
  beforeStart?: (workspace: string) => void;
}

export type StimStartResult = StartFacts;

export interface StimReloadOptions {
  platform?: ReloadPlatform;
  signal?: AbortSignal;
  /** Runs once with the resolved workspace before usage recording or a reload; throwing refuses the operation. */
  beforeReload?: (workspace: string) => void;
}

export type StimReloadResult = ReloadFacts;

export interface StimDiagnosticsOptions {
  /** Maximum number of records, default 200. Zero returns paths without records. */
  tail?: number;
  errorsOnly?: boolean;
  signal?: AbortSignal;
}

/** The diagnostics options as an engine of any Stim build receives them. */
export type EngineDiagnosticsOptions = Omit<StimDiagnosticsOptions, 'errorsOnly'> & { errors?: boolean };

export interface StimDiagnostics {
  directory: string;
  records: NdjsonRecord[];
}

export interface StimLogsOptions {
  slot?: string;
  sources?: LogSource[];
  minLevel?: LogLevel;
  since?: string;
  grep?: string;
  tail?: number;
  errorsOnly?: boolean;
  signal?: AbortSignal;
}

export interface StimReadOptions {
  signal?: AbortSignal;
}

export type StimPlanOptions = (
  | { platform: 'ios' | 'android'; slot?: string }
  | { platform: 'macos' | 'windows' | 'linux' }
) &
  StimReadOptions;

export type StimPlan = BuildPlanPayload | MacosBuildPlanPayload | WindowsPlanReport | LinuxPlanReport;

export interface StimDoctorOptions extends StimReadOptions {
  platform?: 'ios' | 'android';
  /** Records completed iOS/Android checks in project state. Defaults to false for report-only reads. */
  record?: boolean;
}

export interface StimDoctorRepairOptions extends Omit<StimDoctorOptions, 'record'> {
  /** Called with the canonical project root before repairs; throwing refuses the operation. */
  beforeRepair?: (workspace: string) => void;
}

export interface StimDeviceUnlockOptions extends StimReadOptions {
  platform?: 'ios' | 'android';
  slot?: string;
  /** Called with the canonical project root before releasing leases; throwing refuses the operation. */
  beforeUnlock?: (workspace: string) => void;
}

export interface StimDeviceToolOptions extends StimReadOptions {
  request: DeviceToolRequest;
  slot?: string;
  /** Called with the canonical workspace before mutation; throwing refuses the change. */
  beforeTool?: (workspace: string) => void;
}

export interface StimMachineAccessOptions extends StimReadOptions {
  /** The setup ticket generated by the caller. Omit to reuse or generate tickets for the configured machines. */
  ticket?: string;
}

export type StimDoctorReport = DoctorReport;
export type StimGcOptions = GcReadOptions & StimReadOptions;
export type StimGcReport = Exclude<GcPayload, { code: string }>;
export type StimGcMutationOptions = Omit<StimGcOptions, 'measureBuildState'>;
export type StimGcItem = import('../commands/gc/item.ts').GcItem;
export interface StimGcItemOptions extends StimReadOptions {
  item: StimGcItem;
}
interface StimGcItemResult {
  results: import('../commands/gc/results.ts').GcResult[];
  exitCode: 0 | 1;
}
export interface StimGcMutationResult {
  report: StimGcReport;
  exitCode: 0 | 1;
}

export interface StimWorktreeWarmOptions extends StimReadOptions {
  /** Called for each canonical workspace in the resolved warming scope before effects; throwing refuses warming. */
  beforeWarm?: (workspace: string) => void;
}

export interface StimWorktreeWarmResult {
  exitCode: 0 | 1;
}

export interface StimWorktreeAddOptions extends StimReadOptions {
  /** Where to create the worktree. Relative paths resolve against the client's projectRoot. */
  path: string;
  /** Creates this branch at commitish for the new worktree, as `git worktree add -b` does. */
  branch?: string;
  /** The commit to check out, as `git worktree add` reads it. Defaults to HEAD. */
  commitish?: string;
}

export interface StimWorktreeAddResult {
  /** 1 when the worktree exists but its warm did not complete. */
  exitCode: 0 | 1;
  /** The canonical path of the new worktree. */
  path: string;
}

export interface StimWorktreeRemoveOptions extends StimReadOptions {
  /** Called for each canonical workspace in the resolved cleanup scope before effects; throwing refuses cleanup. */
  beforeRemove?: (workspace: string) => void;
  /** Defaults to the client's projectRoot. Relative paths resolve against that directory. */
  target?: string;
  /** Allows removal with uncommitted or unpushed work or initialized submodules, as CLI --force does. */
  force?: boolean;
}

export interface StimWorktreeRemoveResult {
  /** True once the linked Git worktree is removed, even if later branch cleanup fails. */
  removed: boolean;
  /** Source checkout environment cleanup can succeed without removing the checkout. */
  exitCode: 0 | 1;
}

export type StimSettings = SettingsPayload;
export type StimSettingWriteResult = SettingWriteResult;

export interface StimSettingWriteOptions extends StimReadOptions {
  scope?: SettingScope;
  /** Runs once with the resolved workspace before mutation; throwing refuses the write. */
  beforeWrite?: (workspace: string | null) => void;
  /** @internal For stim-server: who asked for the write, as the settings log records it. */
  source?: string;
}

export type StimStats = StatsReport;

export type StimRemoteMachines = RemoteListing;

export interface StimClient {
  readonly projectRoot: string;
  /** Starts or reuses the app's dev server; resources remain workspace-owned until stop is called. */
  start(options?: StimStartOptions): Promise<StimStartResult>;
  /** @internal For Stim Desktop and stim-server; not part of the `stim` API and may change in any release. Returns this home's persistent nonsecret identity, initializing it under the config lock on first use. */
  identity(options?: StimReadOptions): Promise<string>;
  /** Reads findings with a 60 second execution and 35 second cleanup budget. Never repairs; records a completed check only with `record: true`. */
  doctor(options?: StimDoctorOptions): Promise<StimDoctorReport>;
  /** Contacts each machine in remote.machines and reports it as `stim remote list --json` prints it. Works from any directory; asks nothing new. */
  remoteMachines(options?: StimReadOptions): Promise<StimRemoteMachines>;
  /** Applies the repairs offered by doctor --fix, then returns the report and any repair refusal. */
  repairDoctor(options?: StimDoctorRepairOptions): Promise<{ report: StimDoctorReport; exitCode: 0 | 1 }>;
  /** Releases only this project's device leases, optionally filtered by platform and slot. */
  unlockDevice(options?: StimDeviceUnlockOptions): Promise<import('../engine/device-lease.ts').ReleasedLease[]>;
  /** @internal For Stim Desktop and stim-server; not part of the `stim` API and may change in any release. Changes only this workspace's owned local virtual device, with a 60 second execution and 35 second cleanup budget. Cancellation before admission refuses mutation; an admitted change finishes within that budget. */
  deviceTool(options: StimDeviceToolOptions): Promise<import('../commands/device-tools.ts').ToolResult>;
  /** @internal For Stim Desktop and stim-server; not part of the `stim` API and may change in any release. Requests build/device-host approval with a 120 second execution and 35 second cleanup budget. Never grants access or repairs project state. */
  requestMachineAccess(options?: StimMachineAccessOptions): Promise<StimDoctorReport>;
  /** Predicts the configured native build with a 60 second execution and 35 second cleanup budget; never builds or launches. */
  plan(options: StimPlanOptions): Promise<StimPlan>;
  /** Reads the GC dry run at the measured or given pressure level, with the storage sections, with a 60 second execution and 35 second cleanup budget. Never deletes, repairs or shuts down idle resources. */
  previewGarbage(options?: StimGcOptions): Promise<StimGcReport>;
  /** Runs one maintenance pass at the measured or given pressure level and deletes, preserving partial results and waiting for owned cleanup before releasing maintenance admission. */
  collectGarbage(options?: StimGcMutationOptions): Promise<StimGcMutationResult>;
  /** @internal For Stim Desktop and stim-server; not part of the `stim` API and may change in any release. Deletes one shared cache, the idle workspaces' build outputs, one archive or part of it, a helper daemon's memory, or an unused simulator runtime or Android system image, under maintenance admission. */
  deleteGarbageItem(options: StimGcItemOptions): Promise<StimGcItemResult>;
  /** Creates a linked worktree with `git worktree add` semantics and warms it from the source checkout. */
  addWorktree(options: StimWorktreeAddOptions): Promise<StimWorktreeAddResult>;
  /** Copies missing ignored state from the source checkout into this linked worktree. */
  warmWorktree(options?: StimWorktreeWarmOptions): Promise<StimWorktreeWarmResult>;
  /** Removes a linked worktree or reclaims a source checkout's environment using the CLI safety checks. */
  removeWorktree(options?: StimWorktreeRemoveOptions): Promise<StimWorktreeRemoveResult>;
  /** Builds an artifact without acquiring a device or starting a runtime. */
  build<P extends StimBuildOptions['platform']>(
    options: StimBuildOptions & { platform: P },
  ): Promise<Extract<StimBuildResult, { platform: P }>>;
  build(options: StimBuildOptions): Promise<StimBuildResult>;
  run<P extends StimPlatform>(
    options: StimRunOptions & { platform: P },
  ): Promise<Extract<StimRunResult, { platform: P }>>;
  run(options: StimRunOptions): Promise<StimRunResult>;
  /** Stops this workspace, including resources created before a failed run. Use a fresh signal for cleanup. */
  stop(options?: StimStopOptions): Promise<StimStopResult>;
  /** Requests a JavaScript or owned Chrome reload. Completion is not observed; cancellation cannot undo a sent request. */
  reload(options?: StimReloadOptions): Promise<StimReloadResult>;
  /** Reads the existing local timeline in process; available even when run failed before creating any logs. */
  diagnostics(options?: StimDiagnosticsOptions): Promise<StimDiagnostics>;
  /**
   * Every setting with its effective value, origin and per-layer values for this project, as `stim settings --json`
   * prints them. Runs in the calling process without blocking its event loop on child processes.
   */
  settings(options?: StimReadOptions): Promise<StimSettings>;
  /** Writes CLI text (including JSON for object/array settings) to one layer; returned sensitive values are masked. */
  setSetting(key: string, value: string, options?: StimSettingWriteOptions): Promise<StimSettingWriteResult>;
  /** Removes one layer value. Cancellation prevents a pending write; committed writes finish recording cleanup. */
  unsetSetting(key: string, options?: StimSettingWriteOptions): Promise<StimSettingWriteResult>;
  /**
   * Run and build-cache counts for this project and machine, build placement and the last recorded agent-device and
   * SwiftPM cache usage, as `stim stats --json` prints them except that the usage figures are not measured again.
   * Runs in the calling process without blocking its event loop on child processes.
   */
  stats(options?: StimReadOptions): Promise<StimStats>;
  /** Reads the merged raw log timeline, including native crashes and agent actions, as `stim logs --json`. */
  logs(options?: StimLogsOptions): Promise<NdjsonRecord[]>;
  /** Emits backfill, then appended records until stopped or aborted. With onBackfill, initial batches are awaited there instead. */
  followLogs(
    options: StimLogsOptions,
    onRecord: (record: NdjsonRecord) => void,
    onBackfill?: (records: readonly NdjsonRecord[]) => Promise<void>,
  ): Promise<() => void>;
}

/**
 * The client an engine of any Stim build runs: operation names and options keep the names they had when
 * builds started routing operations to each other, so a client of one build can call an engine of another.
 */
/**
 * stim-server's gc report: `budgetMs` replaces the 60 second report budget, and `record` reads the shared report that
 * stimd keeps, without build-state measurement, saves it to the cache and hands each part to `onPart` as it is read.
 */
export type EngineGcOptions = StimGcOptions & {
  budgetMs?: number;
  record?: true;
  onPart?: (part: GcReportPartial) => void;
};

/** Starts or stops the workspace's declared services, or the one named, as `stim services start|stop` does. */
export interface EngineServicesOptions extends StimReadOptions {
  action: 'start' | 'stop';
  name?: string;
}

export interface EngineClient extends Omit<StimClient, 'previewGarbage' | 'run' | 'diagnostics'> {
  gc(options?: EngineGcOptions): Promise<StimGcReport>;
  /** @internal For stim-server's services actions; not part of the `stim` API and may change in any release. */
  services(options: EngineServicesOptions): Promise<import('../services.ts').ServiceOutcome[]>;
  run<P extends StimPlatform>(
    options: EngineRunOptions & { platform: P },
  ): Promise<Extract<StimRunResult, { platform: P }>>;
  run(options: EngineRunOptions): Promise<StimRunResult>;
  diagnostics(options?: EngineDiagnosticsOptions): Promise<StimDiagnostics>;
}

export interface StimFailure {
  code: string;
  message: string;
  remedy: string | null;
  details?: unknown;
}
