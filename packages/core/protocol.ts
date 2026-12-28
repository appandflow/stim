import type {
  BuildPlanPayload,
  MacosBuildPlanPayload,
  WindowsPlanReport,
  LinuxPlanReport,
  BuildHistoryEntry,
  HostedDeviceRequest,
  HostedDeviceOfferRequest,
  HostedDeviceOffer,
  HostedDeviceSession,
  HostedDevicePhase,
  HostedDevicePlatform,
  HostedAppOffer,
  HostedAppDelivery,
  HostedAppLaunch,
  HostedLogsCursor,
  HostedLogsPage,
  NdjsonRecord,
  ArchivedSummary,
  ArchivedUsage,
  ArchivedWorkspace,
  EnvironmentState,
  KeyedDelta,
  MachineView,
  MaintenanceStatus,
  WorkspaceSummary,
  WorktreeFacts,
  WorktreeRow,
  SettingScope,
  SettingWriteResult,
  SetupCapability,
  SetupJournal,
  TailnetIdentity,
} from './state/index.ts';

export const PROTOCOL_VERSION = 2;

export const PROTOCOL_SCHEMA_FILE = 'protocol.schema.json';

/**
 * `read` serves state. `control` also runs {@link ACTIONS}; only the machine grants it. `build` lets another machine run
 * project code here to build for it; it never comes with `read` or `control`, and only the machine approves it.
 * `device-host` permits a client's native app code in its own hosted sessions, and grants no other capability. `test`
 * is a separate worker approval that can authorize managed engine updates. `settings` lets another machine write this
 * machine's settings through `settings.write`, except the gate and sensitive ones; it grants no other capability.
 */
export const CAPABILITIES = ['read', 'control', 'build', 'device-host', 'test', 'settings'] as const;

export type Capability = (typeof CAPABILITIES)[number];

/**
 * The wire integer between Stim CLIs, daemons, servers and workers, sent in `hello.client` and in the `hello` result.
 * It changes only on a removal, rename or change of meaning; an addition answers `unknown-method` on an older side.
 * A server refuses a missing or lower one on its network listener; a client refuses a server that sends a lower one.
 * Peer 2 offloads through `job.start`, which runs the client's exact build on the worker.
 */
export const PEER = 3;

/** The refusal a CLI gives a worker or device host whose `peer` is missing or lower than {@link PEER}. */
// compat C12 permanent
export function peerTooOld(machine: string, stim: string, peer: number, version: string): string {
  const sent = peer > 0 ? `peer ${peer}` : 'no peer';
  const install = `on ${machine} run: npm i -g stim@${version} && stim service install`;
  return `peer-too-old: ${machine} runs stim ${stim} (${sent}), this Mac needs peer ${PEER}; ${peer > 0 ? `run stim remote update ${machine} --to ${version}, or ${install}` : install}`;
}
// compat end

/** Stim Mobile's wire integer, under the same rule as {@link PEER}. */
export const PHONE_API = 2;

/** Stim Desktop's wire integer, under the same rule as {@link PEER}. */
export const DESKTOP_API = 1;

/**
 * What a machine can do because of what it is, not which Stim it runs, listed in `hello.host.capabilities`.
 * `physical-ios` and `physical-android` stream and control that platform's leased physical device; the `macos-*`
 * entries are the macOS window view and its controls; `duo-frames` is the Surface Duo frame; `native-xcode-build` and
 * `native-xcode-toolchain` build Xcode projects for other machines. Only a Mac lists the iOS and macOS entries.
 */
export const HOST_CAPABILITIES = [
  'physical-ios',
  'physical-android',
  'windows-window',
  'linux-window',
  'macos-window',
  'macos-windows',
  'macos-window-select',
  'macos-window-control',
  'macos-keyboard-extended',
  'duo-frames',
  'native-xcode-build',
  'native-xcode-toolchain',
] as const;

export type HostCapability = (typeof HOST_CAPABILITIES)[number];

export const METHODS = [
  'hello',
  'desktop.authenticate',
  'desktop.reports.get',
  'desktop.reports.subscribe',
  'desktop.reports.invalidate',
  'desktop.settings.get',
  'desktop.settings.schema',
  'desktop.settings.write',
  'desktop.logs.subscribe',
  'desktop.doctor.run',
  'desktop.machine-access.subscribe',
  'desktop.remedy.subscribe',
  'desktop.stop.subscribe',
  'desktop.reload.subscribe',
  'desktop.start.subscribe',
  'desktop.run.subscribe',
  'desktop.build.subscribe',
  'desktop.gc.subscribe',
  'desktop.gc.item.subscribe',
  'desktop.worktree.remove.subscribe',
  'desktop.worktree.warm.subscribe',
  'desktop.plan.get',
  'desktop.plan.cancel',
  'desktop.setup.subscribe',
  'desktop.setup.answer',
  'route.setup',
  'workspaces.subscribe',
  'workspace.subscribe',
  'machine.subscribe',
  'builds.history',
  'archived.list',
  'worktrees.list',
  'maintenance.get',
  'logs.query',
  'logs.subscribe',
  'stats.get',
  'settings.get',
  'settings.schema',
  'settings.write',
  'workspace.files',
  'workspace.diff',
  'frames.subscribe',
  'frames.keyframe',
  'frames.seek',
  'frames.live',
  'replay.range',
  'archive.detail',
  'replay.keyframe',
  'recording.set',
  'build.plan',
  'machine.get',
  'machine.history',
  'machine.details',
  'unsubscribe',
  'action',
  'control.begin',
  'control.end',
  'input.touch',
  'input.text',
  'input.button',
  'input.rotate',
  'input.posture',
  'input.simulator',
  'input.scroll',
  'input.key',
  'input.window',
  'input.clipboard.set',
  'input.clipboard.get',
  'device.rename',
  'push.register',
  'push.unregister',
  'notifications.list',
  'build.offer',
  'build.sync',
  'build.fingerprint',
  'build.start',
  'build.cancel',
  'build.artifact',
  'build.cached-artifact',
  'build.attach',
  'area.wait',
  'test.offer',
  'test.start',
  'test.cancel',
  'job.start',
  'build.area.drop',
  'device-host.runtime.install',
  'device-host.offer',
  'device-host.reserve',
  'device-host.attach',
  'device-host.stop',
  'device-host.app.offer',
  'device-host.app.chunk',
  'device-host.app.handoff',
  'device-host.app.launch',
  'device-host.app.attach',
  'device-host.app.state',
  'device-host.logs.query',
  'device-host.metro.open',
  'device-host.metro.ports',
  'device-host.metro.close',
  'device-host.metro.link',
  'device-host.reverse.set',
  'device-host.agent.exec',
  'device-host.agent.artifact.chunk',
  'device-host.agent.artifact.ack',
  'device-host.frames.subscribe',
  'device-host.frames.keyframe',
  'device-host.frames.congested',
  'device-host.presence.subscribe',
  'device-host.unsubscribe',
  'device-host.control.begin',
  'device-host.control.end',
  'device-host.input.touch',
  'device-host.input.text',
  'device-host.input.scroll',
  'device-host.input.key',
  'device-host.input.button',
  'device-host.input.rotate',
  'device-host.input.posture',
  'device-host.input.window',
  'device-host.input.clipboard.set',
  'device-host.input.clipboard.get',
  'engine.update.status',
  'engine.update',
  'engine.update.chunk',
  'machines.update.start',
  'machines.update.status',
  'device-host.sessions',
  'device-host.sessions.stop',
  'share.start',
  'share.stop',
  'share.list',
  'presence.publish',
] as const;

/**
 * The methods that update the Stim engine this server's `stim service` runs. A machine this one approved for `build` or
 * `device-host` may call them; they need neither `read` nor `control`.
 */
export const ENGINE_UPDATE_METHODS = ['engine.update.status', 'engine.update', 'engine.update.chunk'] as const;

/**
 * A build or test connection starts jobs of its own kind. `build.area.drop`
 * asks the machine to drop the caller's own area for a checkout it removed.
 */
export const BUILD_METHODS = ['job.start', 'build.area.drop'] as const;

/**
 * The methods a build or test connection sends after `job.start`: stimd passes them to the job unread, and the job,
 * which runs the client's own build, answers them.
 */
export const OFFLOAD_JOB_METHODS = [
  'build.offer',
  'build.sync',
  'build.fingerprint',
  'build.start',
  'build.cancel',
  'build.artifact',
  'build.cached-artifact',
  'build.attach',
  'area.wait',
  'test.offer',
  'test.start',
  'test.cancel',
] as const;

/**
 * What `job.start` spawns: `offload-build` serves every build method, `offload-probe` only `build.offer`, and
 * `offload-test` `build.sync` and the `test.*` methods. `offload-test` needs the worker's `test` approval of the
 * client, the others its `build` approval.
 */
export const OFFLOAD_JOB_KINDS = ['offload-build', 'offload-probe', 'offload-test'] as const;

/** The 12-hex id of a Stim build: the first 12 hex characters of its `stimBuildDigest`. */
export const STIM_BUILD_ID_PATTERN = '^[0-9a-f]{12}$';

/** Methods restricted to explicitly approved device-host clients. */
export const DEVICE_HOST_METHODS = [
  'device-host.runtime.install',
  'device-host.offer',
  'device-host.reserve',
  'device-host.attach',
  'device-host.stop',
  'device-host.app.offer',
  'device-host.app.chunk',
  'device-host.app.handoff',
  'device-host.app.launch',
  'device-host.app.attach',
  'device-host.app.state',
  'device-host.logs.query',
  'device-host.metro.open',
  'device-host.metro.ports',
  'device-host.metro.close',
  'device-host.metro.link',
  'device-host.reverse.set',
  'device-host.agent.exec',
  'device-host.agent.artifact.chunk',
  'device-host.agent.artifact.ack',
  'device-host.frames.subscribe',
  'device-host.frames.keyframe',
  'device-host.frames.congested',
  'device-host.presence.subscribe',
  'device-host.unsubscribe',
  'device-host.control.begin',
  'device-host.control.end',
  'device-host.input.touch',
  'device-host.input.text',
  'device-host.input.scroll',
  'device-host.input.key',
  'device-host.input.button',
  'device-host.input.rotate',
  'device-host.input.posture',
  'device-host.input.window',
  'device-host.input.clipboard.set',
  'device-host.input.clipboard.get',
] as const;

export type Method = (typeof METHODS)[number];

/**
 * A web share's chosen link path, `/s/<slug>/`: 3 to 32 lowercase letters, digits and hyphens, starting and ending with
 * a letter or digit. Always shorter than the 43-character URL token, so a slug never reads as one.
 */
export const SHARE_SLUG_PATTERN = '^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$';
/** Slugs a share cannot take: `/s/assets/` serves the viewer's bundled files. */
export const RESERVED_SHARE_SLUGS: readonly string[] = ['assets'];

export const PUSH_TOKEN_PATTERN = '^(Expo|Exponent)PushToken\\[[^\\]\\s]{1,256}\\]$';

/**
 * `unauthorized`, `pairing-expired` and `protocol-unsupported` refuse the client until it pairs again or
 * updates; `unknown-secret` means the server does not hold the pairing token or setup ticket (yet), so a client with a
 * setup ticket retries until setup runs; `home-unavailable` means the server cannot read its Stim home, so it cannot
 * tell whether it knows the client, and is never a revocation; clients retry the others. A network connection's
 * refusals during the handshake arrive as the WebSocket close reason.
 */
export const ERROR_CODES = [
  'unauthorized',
  'pairing-expired',
  'protocol-unsupported',
  'unknown-secret',
  'home-unavailable',
  'bad-request',
  'unknown-method',
  'already-authenticated',
  'unknown-subscription',
  'unknown-workspace',
  'limit-exceeded',
  'slow-client',
  'status-failed',
  'logs-failed',
  'stim-failed',
  'frames-failed',
  'forbidden',
  'unknown-action',
  'action-busy',
  'action-failed',
  'device-busy',
  'unknown-session',
  'no-recording',
  'build-refused',
  'build-busy',
  'job-unavailable',
  'job-refused',
  'job-needs-package',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

/** @asType integer */
type Integer = number;

/**
 * @asType integer
 * @minimum 0
 */
type NonNegativeInteger = number;

/**
 * @asType integer
 * @minimum 1
 */
type PositiveInteger = number;

/**
 * @asType integer
 * @minimum 0
 * @maximum 4294967295
 */
type Uint32 = number;

/**
 * @asType integer
 * @minimum 1
 * @maximum 65535
 */
type TcpPort = number;

/**
 * @asType integer
 * @minimum 1
 * @stimMaximum FRAME_FPS.video
 */
type FrameFps = number;

/**
 * @asType integer
 * @stimMinimum FRAME_EDGE.min
 * @stimMaximum FRAME_EDGE.max
 */
type FrameEdge = number;

/**
 * @minimum 0
 * @maximum 1
 */
type UnitFraction = number;

/** @minimum 0 */
type NonNegativeNumber = number;

/** @minLength 1 */
type NonEmptyString = string;

/**
 * @minLength 1
 * @maxLength 4096
 */
type PathText = string;

/**
 * @minLength 1
 * @maxLength 1024
 */
type ShortText = string;

/** @pattern ^[0-9a-f]{64}$ */
type Sha256Hex = string;

/** @contentEncoding base64 */
type Base64Data = string;

/** @format date-time */
type IsoDateTime = string;

/** @pattern ^[A-Za-z0-9_-]{43}$ */
type Base64UrlToken = string;

/** @pattern ^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$ */
type SlotName = string;

/** @pattern ^[a-z][a-z0-9-]{0,31}$ */
type ServiceName = string;

/**
 * @pattern ^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$
 * @stimNotEnum RESERVED_SLOT_NAMES
 */
type SafeSlotName = string;

/**
 * @minLength 1
 * @pattern ^(?!.*\.\.)[^/\\\u0000]+$
 */
type ArchiveId = string;

/** @pattern ^[^\u0000]*$ */
type GrepPattern = string;

/** @stimPattern BUILD_REPO_PATTERN */
type BuildRepo = string;

/**
 * @stimPattern BUILD_REPO_PATTERN
 * @stimNotPattern [.][cC][lL][aA][iI][mM][sS]$
 */
type BuildAreaDropRepo = string;

/** @pattern ^[0-9]{1,3}$ */
type BuildJdkMajor = string;

/** @pattern ^[0-9a-f]{16}$ */
type WarmthProjectId = string;

/** @pattern ^[A-Za-z_][A-Za-z0-9_]*$ */
type SwiftpmEnvVar = string;

/** @pattern ^[A-Za-z0-9_.-]{1,100}$ */
type SwiftpmProduct = string;

/**
 * @minLength 8
 * @maxLength 128
 */
type SharePassword = string;

/** @pattern ^[A-Za-z0-9_-]{1,128}$ */
type PlanRequestId = string;

/**
 * @minLength 1
 * @maxLength 256
 */
type SettingKey = string;

/**
 * @minLength 1
 * @maxLength 256
 */
type StimBuildShort = string;

/** @maxLength 2000 */
type PluginSiblingPath = string;

/**
 * @asType integer
 * @minimum 0
 * @maximum 3
 */
type QuarterTurns = number;

type DesktopSetupCapability = Extract<SetupCapability, 'build' | 'device-host'>;

export type RequestId = Integer | string;

/**
 * The first request on a connection, after the Noise handshake on a network connection or none on the local Unix
 * socket. Authentication already happened; capabilities come from the server's record of the client's key.
 */
export interface HelloParams {
  /**
   * `runId` is the CLI invocation's id: letters, digits, `.`, `_`, `-`, at most 64. The server puts it on its log lines
   * for the connection. A CLI, daemon or server sends `peer`, Stim Mobile `phoneApi`, Stim Desktop `desktopApi`.
   */
  client: {
    name: string;
    version: string;
    /** @pattern ^[A-Za-z0-9._-]{1,64}$ */
    runId?: string;
    peer?: Integer;
    phoneApi?: Integer;
    desktopApi?: Integer;
  };
  /**
   * Which of the key's own records this connection acts as: its `build`, `device-host`, `test` or `settings` approval.
   * Without it, the pairing in `devices.json`. It never widens what a record allows.
   */
  access?: 'build' | 'device-host' | 'test' | 'settings';
  /** On the local Unix socket only: asks for the private Desktop bootstrap challenge. It grants nothing by itself. */
  desktopBootstrap?: true;
}

/**
 * Who runs the server: Stim Desktop, a service unit or a person's own `stim serve`; what the machine can do; and, under
 * Stim Host, the grants macOS gives that app, or null if unavailable or not under Stim Host.
 */
export interface HelloHost {
  owner: 'desktop' | 'service' | 'cli';
  capabilities: HostCapability[];
  app: { name: string; screenRecording: boolean; accessibility: boolean } | null;
  /**
   * Whether the screen of the login session the server runs in is locked now, and whether it has an active display. Sent
   * by a Mac to a `device-host` client; null when macOS did not say, absent from an older server and other platforms.
   */
  screenLocked?: boolean | null;
  hasDisplay?: boolean | null;
  /** Sent by a Mac to a `device-host` client. */
  deviceHost?: DeviceHostReadiness;
}

/** What a hosting Mac reports about its own setup; a field is absent when it does not apply or could not be read. */
export interface DeviceHostReadiness {
  screenLock?: ScreenLockSettings;
  /** The LaunchAgent does not run what `stim service install` writes now. */
  staleService?: { label: string; reason: string };
  /** Why hosted agent commands cannot use agent-device while `hosting.agentDriver` allows it. */
  agentDevice?: { problem: 'missing' | 'no-node' | 'outdated'; version: string | null; required: string };
}

/** The macOS settings that lock the screen or sleep the display; null when unset. */
export interface ScreenLockSettings {
  /** `DisableScreenLock` in `com.apple.loginwindow`. */
  disableScreenLock: boolean | null;
  /** `askForPassword` in `com.apple.screensaver`. */
  askForPassword: boolean | null;
  /** `idleTime` in `com.apple.screensaver`: 0 never starts the screen saver. */
  idleTimeSeconds: Integer | null;
  /** `pmset displaysleep` for the current power source: 0 never sleeps the display. */
  displaySleepMinutes: Integer | null;
}

export interface HelloResult {
  host: HelloHost;
  protocol: Integer;
  peer: Integer;
  phoneApi: Integer;
  desktopApi: Integer;
  /** The `encoding` values `device-host.app.chunk` takes here; a server without the field takes plain chunks only. */
  appChunkEncodings?: string[];
  /**
   * The machine's name, this package's version, the version of the `stim` it runs, and the home directory of the
   * user it runs as, so clients can show paths under it as `~/...`.
   */
  /** `port`, on the local socket only, is the server's TCP port, so a client can tell which server answered. */
  server: {
    name: string;
    version: string;
    stim: string;
    home?: string;
    id?: string;
    port?: Integer;
    channel?: 'latest' | 'next';
  };
  capabilities: Capability[];
  /** The actions this device may run: every one of {@link ACTIONS} with `control`, none without. */
  actions: ActionName[];
  /** The record this connection authenticated as, as `stim-server devices` lists it; `local` on the Unix socket. */
  device: { id: string; name: string };
  /** Present only for a requested private bootstrap on the local Unix socket. */
  desktopBootstrap?: DesktopBootstrapChallenge;
}

/** Per-connection nonce and HMAC-SHA256 proof under the parent's private key, with the `server:` domain. */
export interface DesktopBootstrapChallenge {
  nonce: Base64UrlToken;
  proof: Base64UrlToken;
}

export interface SubscribeResult {
  subscription: string;
}

export interface UnsubscribeParams {
  subscription: string;
}

export const LOG_SOURCES = ['metro', 'client', 'device', 'build', 'agent', 'maintenance', 'placement'] as const;

export type LogSource = (typeof LOG_SOURCES)[number];

export const LOG_LEVELS = ['debug', 'info', 'warn', 'error', 'fatal'] as const;

export type LogLevel = (typeof LOG_LEVELS)[number];

export const MAX_LOG_TAIL = 5000;

export interface LogFilterBase {
  /** @minItems 1 */
  sources?: LogSource[];
  level?: LogLevel;
  slot?: SlotName;
  grep?: GrepPattern;
  errors?: boolean;
  /**
   * @asType integer
   * @minimum 1
   * @stimMaximum MAX_LOG_TAIL
   * @default 5000
   */
  tail?: number;
}

export interface WorkspaceLogFilter extends LogFilterBase {
  workspace: string;
  archive?: never;
}

export interface ArchiveLogFilter extends LogFilterBase {
  archive: ArchiveId;
  workspace?: never;
}

/**
 * The Stim Desktop log viewer's filters, passed to `stim logs`. `workspace` is an environment `path` from a
 * status payload. Exactly one of `workspace` or `archive` (an `archived[].id`) is required. Without `sources`,
 * `errors` keeps the CLI's default error scope. `tail` defaults to {@link MAX_LOG_TAIL}, which is also its maximum.
 */
export type LogFilter = WorkspaceLogFilter | ArchiveLogFilter;

/** Complete retained output on the private local Desktop connection; slot and time bounds are applied by Desktop. */
export interface DesktopLogFilter {
  workspace: string;
  /** @minItems 1 */
  sources?: LogSource[];
  level?: LogLevel;
  grep?: GrepPattern;
  errors?: boolean;
}

/** One record as `stim logs --json` prints it. */
export type LogRecord = NdjsonRecord;

export interface LogsQueryResult {
  records: LogRecord[];
}

/** Without `workspace`, stats and settings cover the machine only. */
export interface WorkspaceParams {
  workspace?: string;
}

/** `stim stats --json`. */
export type StatsResult = Record<string, unknown>;

/** `stim settings --json`; the CLI masks sensitive values. */
export type SettingsResult = Record<string, unknown>;

/** One settings mutation from the Desktop that started this server. Values use CLI text syntax. */
export type DesktopSettingsWriteParams = { cwd: PathText; key: SettingKey; scope?: SettingScope } & (
  | { action: 'set'; value: string }
  | { action: 'unset' }
);

/** One machine-layer settings mutation from another machine. Values use CLI text syntax. */
export type SettingsWriteParams = { key: SettingKey } & ({ action: 'set'; value: string } | { action: 'unset' });

/** A masked write result or the CLI's typed refusal; transport failures use the RPC error channel. */
export type DesktopSettingsWriteResult = SettingWriteResult | { code: string; message: string; remedy: string | null };

export interface DesktopPlanRefusal {
  code: string;
  message: string;
  remedy: string | null;
}

export type DesktopReportTarget =
  | { report: 'doctor'; cwd: PathText; platform?: 'ios' | 'android' }
  | { report: 'gc' | 'gc-history' | 'builds' | 'remote' };

/**
 * A Desktop report. `pending` means no value has been read yet. The gc report answers from its last good value at
 * once: `measuredAt` is when that read started, `refreshing` is set while a newer read runs, and `error` is the last
 * failed read's reason while none runs. While a gc sweep runs, `partial` holds what it has read so far: the payload
 * keys of each finished part, when the sweep started, and when each finished part started.
 */
export interface DesktopReportSnapshot {
  pending: boolean;
  value: Record<string, unknown> | null;
  error?: string;
  measuredAt?: string;
  refreshing?: true;
  partial?: {
    measuredAt: string;
    parts: Partial<Record<'plan' | 'sections' | 'inventory', string>>;
    value: Record<string, unknown>;
  };
}

export interface DesktopReportEvent {
  event: 'desktop-report';
  subscription: string;
  target: DesktopReportTarget;
  snapshot: DesktopReportSnapshot;
}

/** `web` is the workspace's Stim-owned Chrome page, from `stim web`; it has only the default slot. */
export const PLATFORMS = ['ios', 'android', 'web', 'macos', 'windows', 'linux'] as const;

export type Platform = (typeof PLATFORMS)[number];

/** The platforms `build.plan` predicts builds for. */
export type BuildRequestPlatform = Extract<Platform, 'ios' | 'android'>;
export type ControlPlatform = Platform;

/** `reload` also reaches the workspace's Stim-owned Chrome page. */
export const RELOAD_PLATFORMS = ['ios', 'android', 'web'] as const;

export type ReloadPlatform = (typeof RELOAD_PLATFORMS)[number];

export const FRAME_FPS = { default: 5, max: 30, video: 60 } as const;

export const FRAME_EDGE = { min: 240, default: 1280, max: 2048 } as const;

export interface FrameTargetBase {
  /**
   * Requests installed ordinary-device artwork for this live subscription.
   * @default false
   */
  deviceFrame?: boolean;
  /**
   * Requests a composed Duo image carrying the pose used to map its input.
   * @default false
   */
  duoFrame?: boolean;
  platform: Platform;
  /** @default "default" */
  slot?: NonEmptyString;
  /** @default 5 */
  fps?: FrameFps;
  /** @default 1280 */
  maxEdge?: FrameEdge;
  /** The codecs this client decodes. The server picks one when it can encode video; see {@link FramesSubscribeResult}. */
  video?: VideoCodec[];
  rate?: FramesSeekParams['rate'];
  /**
   * Asks for `presence` events about who acts on the device.
   * @default false
   */
  presence?: boolean;
}

export interface WorkspaceFrameTarget extends FrameTargetBase {
  workspace: string;
  archive?: never;
  /** @default false */
  physical?: boolean;
  /**
   * Starts the subscription replaying the footage recorded at `at`, as {@link FramesSeekParams} does, and needs
   * `video`. It needs no running device until `frames.live`, so a stopped workspace's footage can be replayed.
   */
  at?: number;
}

export interface ArchiveFrameTarget extends FrameTargetBase {
  archive: ArchiveId;
  workspace?: never;
  /** @default false */
  physical?: false;
  at: number;
}

/**
 * A device `stim status` lists as owned by `workspace`, in `slot` (`default` when absent). Frames come only
 * from a booted simulator or a running emulator Stim created, or from the page of the workspace's running
 * Stim-owned Chrome (`web`, default slot only). With `physical`, frames come from the physical device the workspace
 * leases in `slot` instead, as `stim status` lists it under `deviceLeases`; an iPhone streams only over a USB
 * cable, and an Android phone over adb. `fps` caps how many frames a second this
 * subscription gets, and `maxEdge` asks for frames scaled to fit that many pixels; the server may send smaller
 * frames, and larger ones while another subscriber of the same device asks for more.
 * Exactly one of `workspace` or `archive` (an `archived[].id`) is required. An archive needs `at`,
 * cannot be physical, and cannot return to live.
 */
export type FrameTarget = WorkspaceFrameTarget | ArchiveFrameTarget;

export const VIDEO_CODECS = ['h264'] as const;

export type VideoCodec = (typeof VIDEO_CODECS)[number];

/**
 * With `video`, frames arrive as binary WebSocket messages, one H.264 access unit each; see {@link VideoPacket}.
 * A subscription whose device falls back to screenshots still sends JSON `frame` events.
 */
export interface FramesSubscribeResult extends SubscribeResult {
  video?: VideoCodec;
}

/** Asks for a keyframe on a video subscription, after the client lost its decoder state. */
export interface KeyframeParams {
  subscription: string;
}

/**
 * Plays recorded footage into a video subscription instead of the live screen: the frame at `at` (epoch
 * milliseconds on the machine's clock) arrives at once, as the access units from the keyframe before it, then playback
 * goes on at `rate` times real time. A `rate` of 0 stays paused on that frame. Time where nothing was recorded is
 * skipped.
 */
export interface FramesSeekParams {
  subscription: string;
  at: number;
  rate: (typeof REPLAY_RATES)[number];
}

export const REPLAY_RATES = [0, 1, 2] as const;

/** `at` is the capture time of the frame shown, at or before the one asked for. */
export interface FramesSeekResult {
  at: number;
}

/** Returns a subscription that seeked to the live screen. */
export interface FramesLiveParams {
  subscription: string;
}

export interface ReplayTargetBase {
  platform: ReloadPlatform;
  slot?: NonEmptyString;
}

export interface WorkspaceReplayTarget extends ReplayTargetBase {
  workspace: string;
  archive?: never;
}

export interface ArchiveReplayTarget extends ReplayTargetBase {
  archive: ArchiveId;
  workspace?: never;
}

/** A device slot with exactly one of `workspace` or `archive` (an `archived[].id`), as `frames.subscribe` names it. */
export type ReplayTarget = WorkspaceReplayTarget | ArchiveReplayTarget;

/** A time range with recorded footage, in epoch milliseconds on the machine's clock. */
export interface ReplaySpan {
  start: number;
  end: number;
}

/** Kinds of timeline marker: an agent `action` on the device, an app or build `error`, and a `crash`. */
export const REPLAY_MARKER_KINDS = ['action', 'error', 'crash'] as const;

/**
 * Something that happened at `at`: an action has agent-device's or the web agent's `command`, such as `press`,
 * `fill`, `open` or `click`. `label` is one line of the log record.
 */
export interface ReplayMarker {
  at: number;
  kind: (typeof REPLAY_MARKER_KINDS)[number];
  command?: string;
  label: string;
  /**
   * Where an agent action landed, as fractions 0-1 of the screen in the orientation its agent-device snapshot
   * measured: the point, or the start of a scroll or swipe, and `x2`/`y2` its end. Absent without a measured screen.
   */
  x?: number;
  y?: number;
  x2?: number;
  y2?: number;
}

/**
 * What can be replayed for a device slot. `enabled` is the workspace's `recording.enabled`; `recording` is true
 * while the server records the device now. `spans` are the recorded ranges, oldest first, and `markers` the agent
 * actions and errors from the start of the first span on.
 */
export interface ReplayRange {
  enabled: boolean;
  recording: boolean;
  spans: ReplaySpan[];
  markers: ReplayMarker[];
}

/** A workspace path from the workspace list. */
export interface WorkspaceRef {
  workspace: NonEmptyString;
}

/** The workspace list, all at once: every workspace's summary, the unprovisioned worktrees and the archives' summary. */
export interface WorkspacesSnapshot {
  workspaces: WorkspaceSummary[];
  worktrees: WorktreeRow[];
  archived: ArchivedSummary;
}

/**
 * The workspace list of a `workspaces.subscribe` subscription. Its first event, `seq` 0, carries `snapshot`; each
 * later one carries what changed since the previous event, `seq` one higher: whole workspaces and worktrees to insert or
 * replace by `path`, the paths that are gone, and the archives' summary when it changed. A client that misses a `seq`
 * subscribes again for a new snapshot.
 */
export interface WorkspacesEvent {
  event: 'workspaces';
  subscription: string;
  seq: NonNegativeInteger;
  snapshot?: WorkspacesSnapshot;
  workspaces?: KeyedDelta<WorkspaceSummary>;
  worktrees?: KeyedDelta<WorktreeRow>;
  archived?: ArchivedSummary;
}

/**
 * One workspace, as `stim status --json` prints its environment, on subscribing and on every change to it. `environment`
 * is null while no workspace has that path.
 */
export interface WorkspaceEvent {
  event: 'workspace';
  subscription: string;
  seq: NonNegativeInteger;
  environment: EnvironmentState | null;
}

/** The machine on subscribing and on every change, with the usage history and own leases a `status` event carries. */
export interface MachineEvent {
  event: 'machine';
  subscription: string;
  seq: NonNegativeInteger;
  machine: MachineView;
  usage?: UsageHistory;
  /** `grantedAt` of the device leases this server holds for phones; absent when it holds none. */
  ownLeases?: string[];
}

/** A workspace's full build history, newest first per platform. */
export interface BuildsHistoryResult {
  builds: EnvironmentState['builds'];
}

/** `before` is the `next` of the previous page; `limit` is at most {@link ARCHIVED_PAGE_LIMIT}. */
export interface ArchivedListParams {
  before?: NonEmptyString;
  /**
   * @asType integer
   * @minimum 1
   * @stimMaximum ARCHIVED_PAGE_LIMIT
   */
  limit?: number;
}

export const ARCHIVED_PAGE_LIMIT = 50;

/** A page of archives, newest removal first, the usage of all of them, and the cursor of the next page or null. */
export interface ArchivedListResult {
  archived: ArchivedWorkspace[];
  usage: ArchivedUsage;
  next: string | null;
}

/** An archived[].id from status; the original workspace is not required. */
export interface ArchiveDetailParams {
  archive: ArchiveId;
}

/** Live-shaped build history and closed recording spans for every retained archive device slot. */
export interface ArchiveDetailResult {
  builds: Partial<Record<'ios' | 'android', BuildHistoryEntry[]>>;
  recordings: { platform: 'ios' | 'android' | 'web'; slot: string; spans: ReplaySpan[] }[];
}

export interface WorkspaceReplayKeyframeParams extends WorkspaceReplayTarget {
  at: number;
}

export interface ArchiveReplayKeyframeParams extends ArchiveReplayTarget {
  at: number;
}

/** A device slot with exactly one of `workspace` or `archive`, and a time in epoch milliseconds on the machine's clock. */
export type ReplayKeyframeParams = WorkspaceReplayKeyframeParams | ArchiveReplayKeyframeParams;

/**
 * The keyframe that starts the recorded segment of about 5 seconds `frames.seek` would show `at` from: the first
 * segment that ends at or after `at`, or the newest one. `start` and `end` are the segment's times, `at` the
 * keyframe's capture time, and `data` the base64 Annex-B access unit, which carries its SPS and PPS.
 */
export interface ReplayKeyframe {
  start: number;
  end: number;
  at: number;
  width: Integer;
  height: Integer;
  posture?: 'folded' | 'unfolded';
  data: Base64Data;
}

/** Turns `recording.enabled` on or off in the machine layer. Needs `control`. */
export interface RecordingSetParams {
  enabled: boolean;
}

/** `recordingsDeleted` lists the workspaces whose recordings turning recording off deleted. */
export interface RecordingSetResult {
  enabled: boolean;
  recordingsDeleted: string[];
}

/**
 * A replaying subscription reached the newest recorded frame, at `at`, and stays paused there; the client can
 * seek again or return to live with `frames.live`.
 */
export interface ReplayEndedEvent {
  event: 'replay-ended';
  subscription: string;
  at: number;
}

export const VIDEO_HEADER_VERSION = 1;

/** The keyframe bit of a {@link VideoPacket}'s flags. */
export const VIDEO_KEYFRAME = 1;

/** The flag bits of a {@link VideoPacket} that carry an iPhone Duo's posture, as `posture` on a `frame` event. */
export const VIDEO_FOLDED = 2;
export const VIDEO_UNFOLDED = 4;

/** Bit 5 marks clockwise artwork quarter-turns in bits 3-4; absent on recordings and unsupported sources. */
export const VIDEO_ARTWORK = 32;

/**
 * The layout of a binary video message, big-endian: u8 version ({@link VIDEO_HEADER_VERSION}), u8 flags
 * ({@link VIDEO_KEYFRAME}, posture bits and {@link VIDEO_ARTWORK}), u16 header length, u32 sequence number of the messages sent on this subscription, f64 capture time in milliseconds since the
 * epoch on the machine's clock, u16 width, u16 height, u8 subscription id length N, N bytes of ASCII subscription
 * id. After the header comes one Annex-B H.264 access unit; a keyframe carries its SPS and PPS. The stream has
 * no B-frames, so each access unit is shown as it arrives.
 */
export interface VideoPacket {
  subscription: string;
  keyframe: boolean;
  sequence: number;
  capturedAt: number;
  width: number;
  height: number;
  posture?: 'folded' | 'unfolded';
  artworkTurns?: number;
  accessUnit: Uint8Array;
}

/** Each action runs one fixed `stim` command in the workspace. */
export const ACTIONS = ['reload', 'stop', 'services-start', 'services-stop'] as const;

export type ActionName = (typeof ACTIONS)[number];

/**
 * `reload` runs `stim reload --json`, with `platform` when more than one platform is live; `stop` runs
 * `stim stop --json`; `services-start` and `services-stop` run `stim services start|stop [service] --json`, and
 * fail when a service failed. `workspace` is an environment `path` from a status payload. Needs `control`.
 */
export type ActionParams =
  | { action: 'reload'; workspace: string; platform?: ReloadPlatform }
  | { action: 'stop'; workspace: string }
  | { action: 'services-start'; workspace: string; service?: ServiceName }
  | { action: 'services-stop'; workspace: string; service?: ServiceName };

/** `output` is the JSON the command printed. */
export interface ActionResult {
  action: ActionName;
  workspace: string;
  output: Record<string, unknown>;
}

/**
 * Starts a control session on the device `stim status` lists as owned by `workspace` in `slot`. Needs
 * `control`. Refused with `device-busy` while an agent, a device lock or another client drives the device,
 * unless `takeOver` is true. `physical` picks the physical device the workspace leases instead, and only while that
 * lease lasts: the server never takes or renews a physical device's lease, so `takeOver` cannot move one between
 * workspaces. A physical iPhone is view only, so it is refused.
 */
export interface ControlBeginParams {
  workspace: string;
  platform: ControlPlatform;
  /** @default "default" */
  slot?: NonEmptyString;
  /** @default false */
  physical?: boolean;
  /** @default false */
  takeOver?: boolean;
}

/**
 * `lease` is the `stim device lock` lease the server holds for the session, or null when it holds none, such
 * as after taking over a device another workspace leases, and always for a web page or native macOS app, which `stim device lock`
 * does not cover. For a physical device it is the workspace's own lease, which the session ends with. `postures` lists what `input.posture` accepts for
 * the device: `folded` and `unfolded` for an iPhone Duo, all three for an emulator with a hinge, and none
 * otherwise.
 */
export interface ControlBeginResult {
  session: string;
  platform: Platform;
  lease: { grantedAt: IsoDateTime | null; expiresAt: IsoDateTime } | null;
  /** @uniqueItems true */
  postures: DevicePosture[];
  /** Secondary buttons and native double clicks are supported by this desktop host. */
  mouseButtons?: true;
  simulator?: SimulatorOptions;
}

/** Available simulator controls and the current guest animation setting; null means unsupported. */
export interface SimulatorOptions {
  canShake: boolean;
  slowAnimations: boolean | null;
}

export type SimulatorCommand = { action: 'read' | 'shake' } | { action: 'slow-animations'; enabled: boolean };

export type InputSimulatorParams = SimulatorCommand & { session: string };

export interface ControlEndParams {
  session: string;
}

export const TOUCH_PHASES = ['down', 'move', 'up'] as const;

export type TouchPhase = (typeof TOUCH_PHASES)[number];

interface InputOptions {
  /** Wait for the helper to dispatch input before ending a short-lived session. */
  confirm?: true;
}

export interface InputTouchParamsBase extends InputOptions {
  session: string;
  phase: TouchPhase;
  x: UnitFraction;
  y: UnitFraction;
}

export interface StandardInputTouchParams extends InputTouchParamsBase {
  mouseButton?: 'right' | 'middle';
  clickCount?: 2;
  x2?: UnitFraction;
  y2?: UnitFraction;
  /**
   * @asType integer
   * @minimum 0
   * @maximum 3
   */
  display?: number;
  duoRevision?: never;
}

export interface DuoInputTouchParams extends InputTouchParamsBase {
  /**
   * The revision of the composed Duo image actually displayed by the client.
   * @format uuid
   * @pattern ^[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$
   */
  duoRevision: string;
  x2?: never;
  y2?: never;
  display?: never;
}

/**
 * `x` and `y` are fractions of the upright screen, origin top-left; on a web page, of its viewport, where a
 * drag scrolls. `display` is 0 for the main display; without it, an iPhone Duo's touch goes to the panel its
 * frames show. `duoRevision` is mutually exclusive with `display`, `x2` and `y2`.
 *
 * `x2` and `y2`, given together, add a second finger at its own point, for a pinch or a two-finger pan on an iOS
 * simulator or an Android device. A two-finger gesture sends `down`, any `move`s and `up` each with both points,
 * and never changes the number of fingers between its `down` and its `up`. A web page, a native macOS app and an
 * iPhone Duo take one finger only.
 */
export type InputTouchParams = StandardInputTouchParams | DuoInputTouchParams;

/** Native desktop pixel scrolling at a normalized point of the captured window. Deltas are capped at 1000 pixels. */
export interface InputScrollParams extends InputOptions {
  session: string;
  x: UnitFraction;
  y: UnitFraction;
  /**
   * @minimum -1000
   * @maximum 1000
   */
  deltaX: number;
  /**
   * @minimum -1000
   * @maximum 1000
   */
  deltaY: number;
}

export const INPUT_KEYS = [
  'escape',
  'tab',
  'return',
  'backspace',
  'left',
  'right',
  'up',
  'down',
  'a',
  'b',
  'c',
  'd',
  'e',
  'f',
  'g',
  'h',
  'i',
  'j',
  'k',
  'l',
  'm',
  'n',
  'o',
  'p',
  'q',
  'r',
  's',
  't',
  'u',
  'v',
  'w',
  'x',
  'y',
  'z',
  '0',
  '1',
  '2',
  '3',
  '4',
  '5',
  '6',
  '7',
  '8',
  '9',
] as const;
export type InputKey = (typeof INPUT_KEYS)[number];
export const KEY_MODIFIERS = ['command', 'shift', 'option', 'control'] as const;
export type KeyModifier = (typeof KEY_MODIFIERS)[number];

/** Pins an owned desktop app window by id, or resumes following its front window with null. */
export interface InputWindowParams extends InputOptions {
  session: string;
  window: Uint32 | null;
}

/** A fixed native key and optional modifiers, sent only to the captured owned app window. */
export interface InputKeyParams extends InputOptions {
  session: string;
  key: InputKey;
  /**
   * @stimMaxItems KEY_MODIFIERS.length
   * @uniqueItems true
   */
  modifiers?: KeyModifier[];
}

export const MAX_INPUT_TEXT = 256;

/** Printable text (ASCII on simulators and emulators), where `\n` presses Return, `\t` Tab and `\b` Delete. */
export interface InputTextParams extends InputOptions {
  session: string;
  /**
   * @minLength 1
   * @stimMaxLength MAX_INPUT_TEXT
   * @pattern ^[^\x00-\x07\x0b-\x1f\x7f-\x9f]+$
   */
  text: string;
}

/** `home` and `lock` on iOS and Android; `back` on Android and web, where it goes back in the page's history; `app-switch` on Android only. */
export const INPUT_BUTTONS = ['home', 'lock', 'back', 'app-switch'] as const;

export type InputButton = (typeof INPUT_BUTTONS)[number];

/**
 * The most UTF-8 bytes of text `input.clipboard.set` takes. A request is one message of at most
 * `MAX_CLIENT_MESSAGE_BYTES` (64 KiB), and JSON escapes a control character in up to six bytes.
 */
export const MAX_CLIPBOARD_BYTES = 8192;

/** The most UTF-8 bytes of device clipboard text `input.clipboard.get` returns. */
export const MAX_CLIPBOARD_READ_BYTES = 65536;

/**
 * Replaces the clipboard of an iOS simulator, an Android emulator or an Android phone with `text`, any Unicode text of
 * at most {@link MAX_CLIPBOARD_BYTES} bytes of UTF-8. With `paste`, the device then pastes it into its focused field
 * (Command-V on an iOS simulator, a paste key event on Android). A web page, a native macOS app and a physical iPhone
 * refuse it. It takes ten inputs of a connection's input budget, not the characters of `input.text`. Stim never logs
 * or records `text`.
 *
 * On an iOS simulator, `paste` text made only of printable ASCII, line breaks and tabs is typed into the focused
 * field as `input.text` pieces instead of pasted, because iOS asks before an app reads text another process put on
 * the clipboard, and a slimmed simulator cannot ask. The typed text takes the field's own typing rules (smart
 * quotes and dashes), the request answers once the first piece is sent, and a second typed paste is refused with
 * `device-busy` until the first has been typed. Other text is pasted with Command-V.
 */
export interface InputClipboardSetParams {
  session: string;
  /** @stimMaxLength MAX_CLIPBOARD_BYTES */
  text: string;
  paste?: boolean;
}

/** `typed` is true when `paste` typed the text instead of pasting it; absent otherwise, so no paste prompt was avoided. */
export interface InputClipboardSetResult {
  typed?: true;
}

/** Reads the device clipboard's text; a clipboard over {@link MAX_CLIPBOARD_READ_BYTES} bytes of UTF-8 is refused, not cut. */
export interface InputClipboardGetParams {
  session: string;
}

export interface InputClipboardGetResult {
  text: string;
}

export interface InputButtonParams {
  session: string;
  button: InputButton;
}

/** `left` turns the device a quarter turn counterclockwise, `right` clockwise. */
export const ROTATE_DIRECTIONS = ['left', 'right'] as const;

export type RotateDirection = (typeof ROTATE_DIRECTIONS)[number];

export interface InputRotateParams {
  session: string;
  direction: RotateDirection;
}

export const DEVICE_POSTURES = ['folded', 'half-open', 'unfolded'] as const;

export type DevicePosture = (typeof DEVICE_POSTURES)[number];

/** Moves the hinge of a device whose `control.begin` result lists `posture`. */
export interface InputPostureParams {
  session: string;
  posture: DevicePosture;
}

/** Predicts the next `ios` or `android` build of `workspace` in `slot` (`default` when absent). */
export interface BuildPlanParams {
  workspace: string;
  platform: BuildRequestPlatform;
  /** @default "default" */
  slot?: SlotName;
}

/** `stim ios|android --plan --json`. It builds, boots and installs nothing, and writes no Stim state. */
export type BuildPlanResult = BuildPlanPayload;
/** A client's repository on a remote machine: letters, digits, `.`, `_` and `-`, at most 80. */
export const BUILD_REPO_PATTERN = '^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$';

/** A version-manager Ruby installation name, without path separators. */
export const BUILD_RUBY_VERSION_PATTERN = '^(?!\\.{1,2}$)[^/\\\\\\u0000\\r\\n]+$';

/** Asks a remote machine what it can build, how busy it is, and how warm its copy of `repo` is. */
export interface BuildOfferParams {
  repo: BuildRepo;
  /** sha256 of the repository's lockfile, compared with the one the machine last installed from. */
  lockfile?: Sha256Hex;
  /** The dependency installation to compare with the lockfile, supported by `build-dependency-cache`. */
  dependencies?: { project: string; packageName: string | null };
  /**
   * The project's normalized .ruby-version; absent uses the worker's default Ruby.
   * @stimPattern BUILD_RUBY_VERSION_PATTERN
   */
  rubyVersion?: string;
  native?: 'xcode' | 'gradle';
  artifact?: BuildArtifactIdentity;
  gradleArtifact?: BuildGradleArtifactQuery;
  reactNativeArtifact?: BuildReactNativeArtifactQuery;
  swiftpmArtifact?: BuildSwiftpmArtifactQuery;
  /** A project plugin's id, version and pins, which the machine checks its own toolchain for that plugin against. */
  plugin?: BuildPluginPins;
  /** The build's platform and the client's project id, which `warm.build` and `warm.project` answer for. */
  warmth?: BuildWarmth;
}

/**
 * What a build is warm for: its platform and `project`, a hash of the client's canonical git common directory and the
 * app's path in the repository, which is the same across every worktree of one repository, bare or not, and differs
 * between apps of one repository.
 */
export interface BuildWarmth {
  platform: 'ios' | 'android' | 'macos' | 'windows' | 'linux';
  project: WarmthProjectId;
}

/**
 * The project plugin a build goes through: its id, its npm package and version, and the pins its own validator reads,
 * such as the versions of the tools its builds need. `integrity` is the lockfile integrity `stim plugin add` recorded
 * for a plugin installed from npm; a build machine refuses a plugin build without it.
 */
export interface BuildPluginPins {
  /** @pattern ^[a-z][a-z0-9-]{0,39}$ */
  id: string;
  /**
   * @minLength 1
   * @maxLength 214
   */
  package: string;
  /**
   * @minLength 1
   * @maxLength 100
   */
  version: string;
  /**
   * @minLength 1
   * @maxLength 1000
   */
  integrity?: string;
  pins: Record<string, unknown>;
}

export interface BuildStimBuildIdentity {
  stimBuild: NonEmptyString;
  compat?: never;
}

export interface BuildCompatIdentity {
  compat: PositiveInteger;
  stimBuild?: never;
}

/**
 * Which Stim built an artifact: exactly one of `stimBuild` (the exact Stim build digest) or `compat` (the build compatibility version).
 */
export type BuildStimIdentity = BuildStimBuildIdentity | BuildCompatIdentity;

export interface BuildReactNativeArtifactQueryBase {
  project: string;
  /**
   * @minLength 1
   * @maxLength 256
   */
  fingerprint: string;
  isExpo: boolean;
}

export interface BuildReactNativeIosToolchainFields {
  arch: NonEmptyString;
  xcode: NonEmptyString;
  simulatorSdk: NonEmptyString;
  cocoapods: NonEmptyString;
  jdk?: NonEmptyString;
}

export interface BuildReactNativeAndroidToolchainFields {
  jdk: NonEmptyString;
  arch?: NonEmptyString;
  xcode?: NonEmptyString;
  simulatorSdk?: NonEmptyString;
  cocoapods?: NonEmptyString;
}

export interface BuildReactNativeIosOptions {
  runtime: NonEmptyString;
  configuration: NonEmptyString;
  scheme: string | null;
  projectPath: NonEmptyString;
  optimizations: { compilationCache: boolean; swiftCompilationCache: boolean | null; prefixMapping: boolean };
}

export interface BuildReactNativeIosArtifactQuery extends BuildReactNativeArtifactQueryBase {
  platform: 'ios';
  toolchain: BuildStimIdentity & BuildReactNativeIosToolchainFields;
  ios: BuildReactNativeIosOptions;
  android?: never;
}

export interface BuildReactNativeAndroidArtifactQuery extends BuildReactNativeArtifactQueryBase {
  platform: 'android';
  toolchain: BuildStimIdentity & BuildReactNativeAndroidToolchainFields;
  android: BuildAndroidOptions;
  ios?: never;
}

/** A post-mutation React Native fingerprint and the requested development build: iOS requires `ios` and the iOS toolchain fields; Android requires `android` and `jdk`. The other platform's toolchain fields are accepted and ignored; its options block is refused. */
export type BuildReactNativeArtifactQuery = BuildReactNativeIosArtifactQuery | BuildReactNativeAndroidArtifactQuery;

/** A declared native Gradle request with a resolved variant, excluding worker-private inputs and APK identity. */
export interface BuildGradleArtifactQuery {
  project: string;
  /** The exact JDK major to revalidate, sent only with native-gradle-peer-jdk. */
  jdk?: BuildJdkMajor;
  sourceDigest: Sha256Hex;
  inputs: GradleOffloadInputs;
  android: Omit<BuildAndroidOptions, 'variant'> & { variant: NonEmptyString };
}

export interface BuildSwiftpmArtifactQueryBase {
  project: string;
  sourceDigest: Sha256Hex;
  inputs: {
    complete: true;
    /** @maxItems 1000 */
    ignored: NonEmptyString[];
    /** @maxItems 1000 */
    outputs: NonEmptyString[];
    /** @maxItems 1000 */
    localFiles: PathText[];
    /** @maxItems 1000 */
    environment: SwiftpmEnvVar[];
  };
  build: {
    product: SwiftpmProduct;
    infoPlist: NonEmptyString;
    /** @maxProperties 256 */
    resources: Record<string, string>;
    assetCatalog: NonEmptyString | null;
  };
}

/** A complete SwiftPM source transfer and repeatable build with exactly one of `stimBuild` or `compat`; private input values stay on the worker. */
export type BuildSwiftpmArtifactQuery = BuildSwiftpmArtifactQueryBase &
  ({ stimBuild: StimBuildShort; compat?: never } | BuildCompatIdentity);

/** Requests a cached build artifact by identity and optional platform-specific artifact query. */
export interface BuildCachedArtifactParams {
  repo: BuildRepo;
  artifact: BuildArtifactIdentity;
  gradleArtifact?: BuildGradleArtifactQuery;
  reactNativeArtifact?: BuildReactNativeArtifactQuery;
  swiftpmArtifact?: BuildSwiftpmArtifactQuery;
}

/** A native artifact identity whose key includes its complete inputs, target and toolchain. */
export interface BuildArtifactIdentity {
  /**
   * @minLength 1
   * @maxLength 256
   */
  fingerprint: string;
  /**
   * @minLength 1
   * @maxLength 1024
   */
  cacheKey: string;
}

export interface CachedBuildArtifact extends BuildArtifactIdentity {
  name: string;
  size: number;
  sha256: string;
  androidPackage?: string;
  prefixMapped?: boolean;
}

/** The toolchain a build must match exactly on both machines. */
export interface BuildToolchain {
  stimBuild: string | null;
  /** The Stim build compatibility version, compared instead of `stimBuild`; absent from an older stim-server. */
  compat?: number;
  /** The OS stim-server runs on, as Node names it; absent from a stim-server older than this field. */
  os?: string;
  arch: string;
  xcode: string | null;
  simulatorSdk: string | null;
  macosSdk: string | null;
  cocoapods: string | null;
  /** Bundler version on PATH for projects whose Gemfile.lock pins CocoaPods; absent from a stim-server older than this field. */
  bundler?: string | null;
  /** Installed iOS simulator runtime identifiers that support an iPhone simulator to build for. */
  runtimes: string[];
  /** The major version of the JDK Gradle runs on there. */
  jdk: string | null;
  /** The majors of every JDK it can find, the one `jdk` names included; absent from a stim-server older than this field. */
  jdks?: string[];
  /** What `xcode-select -p` prints on a Mac; absent from a stim-server older than this field, and while DEVELOPER_DIR is set there. */
  developerDir?: string | null;
  /** The Xcode apps in `/Applications`, with the license and first-launch checks of each while `xcode` is null. */
  xcodeApps?: {
    path: string;
    version: string | null;
    build: string | null;
    license?: boolean;
    firstLaunch?: boolean;
  }[];
  /** The NDK, build-tools and platform directories of its Android SDK; null without an SDK. */
  androidSdk: { ndk: string[]; buildTools: string[]; platforms: string[] } | null;
  /** Whether that SDK has its licenses accepted, so Gradle downloads a missing package; absent from a stim-server older than this field. */
  androidLicenses?: boolean;
  /** The SDK directory `androidSdk` was read from; absent from a stim-server older than this field. */
  androidHome?: string;
}

/**
 * How busy the remote machine is. `running` counts offloaded builds and `max` is how many it runs at once, 0 when
 * unlimited (`server.maxOffloadedBuilds`).
 * `cpus`, `loadPerCore` (5-minute load average per CPU), `builds` (its own Stim native builds plus the offloaded
 * ones), `maxBuilds` (its `concurrency.maxBuilds`, 0 when unlimited), `maxLoadPerCore`, `memoryUsedBytes`
 * (Activity Monitor's Memory Used) and `memoryTotalBytes` are absent from a stim-server older than them. `declined` is why it would refuse a build now, null when it would take one.
 */
export interface BuildCapacity {
  running: number;
  max: number;
  diskFreeBytes: number | null;
  minDiskFreeBytes: number;
  cpus?: number;
  loadPerCore?: number;
  builds?: number;
  maxBuilds?: number;
  maxLoadPerCore?: number;
  memoryUsedBytes?: number;
  memoryTotalBytes?: number;
  declined?: string | null;
}

/**
 * `build` is true when this checkout's area completed a build for the offer's `warmth` under the current home schema,
 * and `project` when another area of the same client did; both are false without `warmth`.
 */
export interface BuildOfferResult {
  area?: 'busy' | 'warm' | 'cold';
  /** Present when `capacity.declined` is only about builds running there or load, so `area.wait` with `slot` waits it out. */
  waits?: true;
  toolchain: BuildToolchain;
  capacity: BuildCapacity;
  warm: { checkout: boolean; dependencies: boolean; build: boolean; project?: boolean };
  artifact?: CachedBuildArtifact | null;
  /**
   * What this machine lacks for the offer's `plugin`, each with the commands that fix it: the plugin's toolchain, or the
   * plugin itself. `fix` says what the commands do when `reason` is not something they install; such a `reason` then
   * says what the machine has, as in `has acme-plugin 1.0.0, not 1.2.3`.
   */
  plugin?: { missing: Array<{ reason: string; commands: string[]; fix?: string }> };
}

/** One file of the client's checkout. A `link` blob holds the symlink's target. */
export interface BuildFile {
  path: NonEmptyString;
  kind: 'file' | 'exec' | 'link' | 'directory';
  size: NonNegativeInteger;
  sha256: Sha256Hex;
}

/**
 * One page of the manifest of `repo`, as `git ls-files -co --exclude-standard` lists it. Pages accumulate until
 * `done`; the next `build.sync` after that starts a new manifest.
 */
export interface BuildSyncParams {
  repo: BuildRepo;
  files: BuildFile[];
  done: boolean;
}

/** A chunk of replay inputs for this connection's synced build, consumed by its next build.start. */
export type BuildFingerprintParams = Pick<
  BuildStartParamsBase,
  'repo' | 'fingerprintSources' | 'fingerprintEnv' | 'fingerprintInputs' | 'fingerprintPodspecs'
>;

/** The digests of this page the machine lacks; the client sends each as binary frames before `build.start`. */
export interface BuildSyncResult {
  missing: string[];
}

/** The Gradle choices of an Android build: `assemble<variant>`, one ABI, and the caches it compiles with. */
export interface BuildAndroidOptions {
  variant: string | null;
  abi: string | null;
  gradleBuildCache: boolean;
  pch: 'auto' | 'on' | 'off';
  compilerCache: 'ccache' | 'none';
  gradleRoot?: string | null;
  module?: string | null;
}

export interface BuildFingerprintSource {
  id: ShortText;
  kind: 'file' | 'package' | 'config' | 'autolinking' | 'manifest' | 'env';
  hash: Sha256Hex;
}

export interface GradleOffloadInputs {
  complete: true;
  ignored: NonEmptyString[];
  outputs: NonEmptyString[];
}

export interface BuildStartNativeXcode {
  provider: 'xcode';
  sourceDigest: Sha256Hex;
  cacheKey: NonEmptyString;
  arch: 'arm64' | 'x86_64' | null;
  /** The non-file parameters of the client's artifact identity, so the machine can name what differs. */
  parameters: Record<string, unknown>;
}

export interface BuildStartNativeGradle {
  provider: 'gradle';
  sourceDigest: Sha256Hex;
  inputs: GradleOffloadInputs;
  cache?: { read: boolean; write: boolean; remote: boolean };
}

export interface BuildStartMacosOptions {
  product: SwiftpmProduct;
  infoPlist: NonEmptyString;
  /** @pattern ^[A-Za-z0-9][A-Za-z0-9.-]{0,199}$ */
  bundleId: string;
  /** @maxProperties 256 */
  resources?: Record<string, string>;
  assetCatalog?: NonEmptyString | null;
  artifactInputs?: BuildSwiftpmArtifactQuery['inputs'];
}

export interface BuildStartParamsBase {
  repo: BuildRepo;
  project: string;
  /** The client's project id (`BuildWarmth.project`); a successful build records it for later offers. */
  warmthProject?: WarmthProjectId;
  iosProjectPath?: string | null;
  /**
   * The id and hash of each source of `fingerprint`, so the machine can name the sources its fingerprint differs in.
   * @maxItems 20000
   */
  fingerprintSources?: BuildFingerprintSource[];
  fingerprintSchema?: PositiveInteger;
  fingerprintEnv?: {
    /** @maxProperties 20000 */
    set: Record<string, string | { path: ShortText }>;
    /** @maxItems 20000 */
    absent: ShortText[];
  };
  fingerprintNative?: 'tracked' | 'generated';
  fingerprintLayout?: { projectPath: string | null; gradleRoot: string | null; module: string | null };
  fingerprintRuntime?: {
    /** @pattern ^[0-9]+\.[0-9]+$ */
    node: string;
    evaluator: Sha256Hex;
    /** @maxProperties 16 */
    packages: Record<string, string | null>;
  };
  /**
   * The client's `cache.fingerprintInputs`, relative to `project`; required when `fingerprintSources` holds their row.
   * @maxItems 20000
   */
  fingerprintInputs?: ShortText[];
  /**
   * Per pod, the podspec whose `Podfile.lock` checksum the client's fingerprint neutralized, with each checkout path
   * replaced by `<stim-checkout>`, and the paths those placeholders replaced, in order.
   * @maxProperties 1000
   * @stimPropertyNamesPattern ^[\w.+-]{1,256}$
   */
  fingerprintPodspecs?: Record<
    string,
    {
      neutral: string;
      /**
       * @minItems 1
       * @maxItems 1000
       */
      paths: ShortText[];
    }
  >;
  android?: BuildAndroidOptions | null;
  stimBuild: NonEmptyString;
  /** The client's Stim build compatibility version, compared instead of `stimBuild` by a machine that reports one. */
  compat?: PositiveInteger;
  /** The JDK major the client's Android build ran on; the machine builds on a JDK of that major. */
  jdk?: BuildJdkMajor;
  cacheArtifact?: boolean;
  /**
   * The client has no Xcode and left pod install to the machine. When the machine's fingerprint after pod install
   * differs from `fingerprint` only in the iOS Podfile.lock row, it builds under and reports its own instead of
   * refusing.
   */
  podsOnWorker?: boolean;
  /**
   * With `podsOnWorker`, from a caller that saw `build-reuse-artifact`: the client's cache reads allow the machine to
   * return the development app it retained under its own fingerprint after pod install instead of compiling. A
   * non-Debug request never carries it, because a retained app carries its builder's JS.
   */
  reuseArtifact?: boolean;
  /**
   * A project plugin's iOS build: its pins, the payload its build reads, and the checkout layout: the folder name the app
   * builds in when it is at the repository root, and the app's relative path to a second checkout the plugin needs beside
   * it, or null. `fingerprint` is the synced manifest's digest, and no artifact is retained.
   */
  plugin?: BuildPluginPins & {
    payload: Record<string, unknown>;
    checkout: {
      /** @pattern ^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$ */
      name: string;
      sibling: PluginSiblingPath | null;
    };
    /** The simulator artifact architecture the plugin builds for; the build gets the request's scheme and configuration with it. */
    arch?: 'arm64' | 'x86_64' | 'all';
  };
}

export interface BuildStartMobileRequiredFields {
  configuration: string | null;
  scheme: string | null;
  runtime: NonEmptyString | null;
  packageName: string | null;
  isExpo: boolean;
  optimizations: Record<string, unknown> | null;
  macos?: BuildStartMacosOptions | null;
}

export interface BuildStartWindowsParams extends BuildStartParamsBase {
  platform: 'windows';
  fingerprint: NonEmptyString;
  configuration: 'debug' | 'release';
  windows: { product: string; buildCommand?: string; executable?: string };
  native?: never;
  macos?: never;
}

export interface BuildStartLinuxParams extends BuildStartParamsBase {
  platform: 'linux';
  fingerprint: NonEmptyString;
  configuration: 'debug' | 'release';
  linux: { product: string; buildCommand?: string; executable?: string };
  native?: never;
  macos?: never;
}

export interface BuildStartMacosParams extends BuildStartParamsBase {
  platform: 'macos';
  macos: BuildStartMacosOptions;
  fingerprint: NonEmptyString;
  native?: BuildStartNativeXcode;
  configuration?: string | null;
  scheme?: string | null;
  runtime?: NonEmptyString | null;
  packageName?: string | null;
  isExpo?: boolean;
  optimizations?: Record<string, unknown> | null;
}

export interface BuildStartMobileParams extends BuildStartParamsBase, BuildStartMobileRequiredFields {
  platform: 'ios' | 'android';
  fingerprint: NonEmptyString;
  native?: BuildStartNativeXcode;
}

export interface BuildStartNativeGradleParams extends BuildStartParamsBase, BuildStartMobileRequiredFields {
  platform: 'android';
  fingerprint: null;
  native: BuildStartNativeGradle;
}

/**
 * Builds the synced manifest of `repo`: macOS requires `macos` and a string `fingerprint`; iOS and Android require
 * `configuration`, `scheme`, `runtime`, `packageName`, `isExpo` and `optimizations`; native Gradle requires `platform: 'android'`
 * and `fingerprint: null`, while every other build requires a string `fingerprint`.
 */
export type BuildStartParams =
  | BuildStartWindowsParams
  | BuildStartLinuxParams
  | BuildStartMacosParams
  | BuildStartMobileParams
  | BuildStartNativeGradleParams;

export interface BuildJobParams {
  job: string;
}

/** Why the worker would not take a test run now, or null when a test slot is free and its load is under its limit. */
export interface TestOfferResult {
  area?: BuildOfferResult['area'];
  /** Present when `declined` is only about busy slots or load, so `area.wait` with `slot` waits it out. */
  waits?: true;
  /** Repeats the `slot` the offer asked for; absent from a worker that knows only test slots. */
  slot?: 'build';
  declined: string | null;
}

/**
 * One whole test run in the synced checkout of `repo`: `argv` in `dir`, a path relative to the checkout, as the
 * client's `stim test` resolved it. `script` is the project's test script when `argv` runs it through `manager`, and
 * `extra` the words passed to that script. The worker sizes the runner's workers to itself, as `stim test` does here.
 */
export interface TestStartParams {
  repo: BuildRepo;
  /**
   * @maxLength 1024
   * @pattern ^(?:|(?![.]{1,2}(?:/|$))(?![.][gG][iI][tT](?:/|$))[^/\u0000]+(?:/(?![.]{1,2}(?:/|$))(?![.][gG][iI][tT](?:/|$))[^/\u0000]+)*)$
   */
  dir: string;
  /** @minItems 1 */
  argv: string[];
  script: string | null;
  manager: 'pnpm' | 'yarn' | 'bun' | 'npm';
  extra: string[];
  /** Detected test kind when the client did not pass an explicit `-- <command>`, so the worker resolves host-dependent runners. */
  kind?: string;
  /** Runs `argv` as `stim build` does, under one of the worker's build slots instead of a test slot. */
  slot?: 'build';
}

/** A chunk of a test run's output, base64, on the stream the command wrote it to. */
export interface TestOutputEvent {
  event: 'test.output';
  job: string;
  stream: 'stdout' | 'stderr';
  data: string;
}

/**
 * The end of a test run, after its last output: the command's exit `code` or `signal`, or `error` when the worker
 * could not run it or stopped it. `started` is false only when the worker refused before the command started (the
 * checkout, the dependency install or the spawn failed), so the client may run it elsewhere.
 */
export interface TestExitEvent {
  event: 'test.exit';
  job: string;
  code: Integer | null;
  signal: string | null;
  started: boolean;
  error?: { code: string; message: string };
}

/** A job taken over by a new connection: its outcome once it ended, else null and its progress follows. */
export interface BuildAttachResult {
  outcome: BuildJobOutcome | null;
}

/** Sent after the artifact's binary frames: the archive's name, size and sha256. */
export interface BuildArtifactResult {
  name: string;
  size: number;
  sha256: string;
  /** True when SwiftPM built the macOS app with prefix mapping. Absent on older unmapped artifacts. */
  prefixMapped?: boolean;
  /**
   * For a macOS job, a single-use token for the staged bundle this machine keeps for a while, which a hosted session of a
   * device-host client on the same tailnet node can take with `device-host.app.handoff`.
   */
  handoff?: string;
}

export type BuildJobOutcome =
  | {
      ok: true;
      artifact: BuildArtifactResult;
      fingerprint: string | null;
      /** The machine returned the app it retained under `fingerprint` instead of compiling. */
      reused?: true;
      sourceDigest?: string;
      androidPackage?: string;
      compilationCache: Record<string, unknown>;
      timings: Record<string, number>;
    }
  | { ok: false; code: string; message: string; timings?: Record<string, number> };

export type MemoryPressure = 'normal' | 'warning' | 'critical';

/** A volume that holds Stim workspaces, Stim home, or the simulators. */
export interface MachineVolume {
  /** `/`, or `/Volumes/<name>` for an external volume. */
  mount: string;
  /** What Stim keeps there: `Workspaces`, `Stim home`, `Simulators`. */
  holds: string[];
  /** Free space without purgeable space, which is what Stim's disk budget measures. */
  freeBytes: number;
  totalBytes: number;
}

/** Cheap machine usage, read in the server process without running `stim`. */
export interface MachineUsage {
  volumes: MachineVolume[];
  /**
   * `usedBytes` is the machine's memory in use, as Activity Monitor's "Memory Used" counts it: app memory, wired and
   * compressed. `pressure` is the macOS memory pressure level. Both are null on other systems or when they cannot
   * be read.
   */
  memory: { totalBytes: number; usedBytes: number | null; pressure: MemoryPressure | null };
  load: { avg1: number; avg5: number; avg15: number; cpus: Integer };
  /**
   * `usage` is the machine's overall CPU busy fraction (0..1), from the tick delta between this call and the
   * previous one. Null on the first call of a server process, since there is no previous sample yet.
   */
  cpu: { usage: number | null; cores: Integer };
  sampledAt: IsoDateTime;
}

/**
 * One `machine.history` sample. `at` is epoch milliseconds. `cpu` is the busy fraction (0..1) since the previous
 * sample. `memoryPressure` is 0 (normal), 1 (warning) or 2 (critical). `diskFreeBytes` is the free space of the
 * startup volume, `/`. A field is null when it could not be read.
 */
export interface UsageSample {
  at: Integer;
  cpu: number | null;
  memoryUsedBytes: number | null;
  memoryPressure: 0 | 1 | 2 | null;
  diskFreeBytes: number | null;
}

/** Returns only the samples taken after `sinceMs`, epoch milliseconds. */
export interface MachineHistoryParams {
  sinceMs?: number;
}

export interface MachineHistory {
  intervalMs: Integer;
  samples: UsageSample[];
}

/**
 * The machine's disk and build detail: the payloads of the `stim gc --dry-run --json` report and of `stim stats --json`, both run in
 * the home directory. A part is null when its command failed, and its `gcError` or `statsError` says why.
 * `measuredAt` is when the commands started. The server keeps one result for 60 seconds, shared by every connection.
 */
export interface MachineDetails {
  gc: Record<string, unknown> | null;
  gcError?: string;
  stats: Record<string, unknown> | null;
  statsError?: string;
  /**
   * `remoteMachines` from `stim doctor --json`; empty when `remote.machines` names none. The reply
   * never waits for doctor: `buildMachines` and `buildMachinesError` are the last result a background doctor run
   * settled, `buildMachinesAt` is when it settled, and `buildMachinesPending` is true while that result is stale
   * (or absent) and a refresh is running. A client that wants the refreshed result asks `machine.details` again.
   */
  buildMachines: BuildMachineReport[] | null;
  buildMachinesError?: string;
  buildMachinesAt?: string;
  buildMachinesPending?: boolean;
  /**
   * The builds this machine ran for other machines, one entry per client, from the audit log. `today` is
   * this machine's local calendar day. Absent from a server older than this field.
   */
  buildClients?: BuildClientSummary[];
  measuredAt: string;
}

export interface BuildClientSummary {
  id: string;
  name: string;
  builds: Integer;
  failed: Integer;
  buildMs: Integer;
  today: { builds: Integer; failed: Integer; buildMs: Integer };
  lastAt: string;
}

/**
 * The first layer that stops this machine from using a remote machine, as `stim doctor --json` reports it under
 * `diagnosis`. `code` is stable; `title` is a short label for a status pill; `message` says what failed and
 * `remedy` what to do. `guide remote` lists the codes.
 */
export interface RemoteDiagnosis {
  layer: 'tailscale' | 'peer' | 'route' | 'server' | 'compat';
  code: string;
  title: string;
  message: string;
  remedy: string;
}

export interface BuildMachineProblem {
  code: string;
  reason: string;
  commands?: string[];
  lead?: string;
  followsFrom?: string;
}

/** One `remote.machines` entry as `stim doctor --json` reports it; `guide facts payloads` defines the fields. */
export interface BuildMachineReport {
  machine: string;
  state: string;
  /** 1-based position in `remote.machines`, added by `stim doctor --json`. */
  priority?: PositiveInteger;
  /** The `remote.machineNames` name a person gave this entry, added by `stim doctor --json`; absent when unset. */
  name?: string;
  /** Present for a state that stops at a layer below approval (`tailscale-off`, `not-on-tailnet`, `unreachable`, `outdated`). */
  diagnosis?: RemoteDiagnosis;
  dnsName?: string;
  /** For `key-unconfirmed`: the fingerprint of the key a `local:` machine answered with, for a person to compare. */
  fingerprint?: string;
  deviceId?: string;
  requestedAt?: string;
  /** The tailnet this machine was signed in to when it first reached the machine; absent for a pairing from before it was kept. */
  tailnet?: TailnetIdentity;
  expiresAt?: string;
  host?: NonNullable<HelloHost['app']>;
  offloadable?: boolean;
  reasons?: string[];
  problems?: BuildMachineProblem[];
  notes?: BuildMachineProblem[];
  capacity?: BuildMachineCapacity;
}

export interface BuildMachineCapacity {
  running?: number;
  max?: number;
  diskFreeBytes?: number | null;
  minDiskFreeBytes?: number;
  cpus?: number;
  loadPerCore?: number;
  builds?: number;
  maxBuilds?: number;
  maxLoadPerCore?: number;
  memoryUsedBytes?: number;
  memoryTotalBytes?: number;
  declined?: string | null;
}

/**
 * What stim-server can push, named like the phone's notification settings: work `started` (a workspace began
 * warming or an agent first drove its device), an agent that looks `stuck`, one that is `looping` on the same
 * failure, work `finished` (the agent stopped after a green build, or the workspace's pull request became ready for
 * review or merged), a `machine` in trouble, and a `control` conflict over a device this phone controls.
 */
export const PUSH_EVENTS = ['started', 'stuck', 'looping', 'finished', 'machine', 'control', 'attention'] as const;

export type PushEvent = (typeof PUSH_EVENTS)[number];

/**
 * How a pushed event is delivered: `alert` with a banner and sound, `silent` to the notification list only (iOS
 * `interruptionLevel` `passive`, the Android `updates` channel). An event the device leaves out of `events` is off.
 */
export const NOTIFICATION_LEVELS = ['alert', 'silent'] as const;

export type NotificationLevel = (typeof NOTIFICATION_LEVELS)[number];

/**
 * When pushes stay silent, in minutes after midnight in the phone's IANA `timeZone`; an `end` before `start` spans
 * midnight. A problem that still holds when they end is pushed then; events during them are not.
 */
export interface QuietHours {
  /**
   * @asType integer
   * @minimum 0
   * @maximum 1439
   */
  start: number;
  /**
   * @asType integer
   * @minimum 0
   * @maximum 1439
   */
  end: number;
  /**
   * @minLength 1
   * @maxLength 64
   */
  timeZone: string;
}

/** Renames only this connection's own record: id is hello.device.id; name follows stim-server devices rename. */
export interface DeviceRenameParams {
  id: string;
  name: string;
}

/** The stored, trimmed name of this connection's own record, using the stim-server devices rename rule. */
export interface DeviceRenameResult {
  name: string;
}

/**
 * Asks the server to push this device's notifications through the Expo push service to `token`, an Expo push
 * token, for at least one event. Registering again replaces the previous registration. `ref` is echoed as
 * `data.ref` in every push, so the phone can tell which machine sent it. `stuckMinutes` is how long a driven workspace
 * must show no activity to look stuck, 15 by default. `levels` sets each event's delivery; an event it leaves out
 * is silent. An older server ignores `levels`. `agentOnly` is accepted from older phones and ignored.
 */
export interface PushRegisterParams {
  /** @stimPattern PUSH_TOKEN_PATTERN */
  token: string;
  /**
   * @minItems 1
   * @uniqueItems true
   */
  events: PushEvent[];
  levels?: Partial<Record<PushEvent, NotificationLevel>>;
  /** @default false */
  agentOnly?: boolean;
  /**
   * @minLength 1
   * @maxLength 128
   */
  ref: string;
  /**
   * @asType integer
   * @minimum 1
   * @maximum 240
   * @default 15
   */
  stuckMinutes?: number;
  quietHours?: QuietHours;
}

/** Why the registered phones did not get a logged notification when it happened. */
export const NOTIFICATION_SUPPRESSIONS = ['muted', 'quiet-hours'] as const;

export type NotificationSuppression = (typeof NOTIFICATION_SUPPRESSIONS)[number];

/** What a logged notification opens, as its push's `data` does. */
export type NotificationTarget =
  | { kind: 'machine' }
  | { kind: 'workspace'; path: string }
  | { kind: 'device'; path: string; platform: Platform; slot: string }
  | { kind: 'build'; path: string; platform: BuildRequestPlatform }
  | { kind: 'url'; path: string; url: string };

/**
 * One oversight notification the server generated, whether or not it was pushed. `seq` grows by one per entry in
 * a log; `id` names the workspace or machine and category, as a push's collapse id does, so a later episode shares
 * it. `suppressed` is set when no registered phone got it at `at`: `muted` when none wants its category,
 * `quiet-hours` when those that do were in quiet hours; a problem that still held when they ended was pushed then.
 */
export interface NotificationEntry {
  seq: PositiveInteger;
  at: IsoDateTime;
  id: string;
  category: PushEvent;
  title: string;
  body: string;
  /** The event's default delivery; a device's `levels` decide how its push was delivered. */
  quiet: boolean;
  target: NotificationTarget;
  suppressed?: NotificationSuppression;
}

/** Returns only the entries after `since`, a `cursor` an earlier list returned. */
export interface NotificationsListParams {
  since?: NonNegativeInteger;
}

/**
 * The server's notification history, newest first. `log` changes when the history starts over, so a cursor or
 * read state kept for another `log` no longer applies; `cursor` is the newest `seq`, 0 for an empty log.
 */
export interface NotificationsListResult {
  log: string;
  cursor: Integer;
  notifications: NotificationEntry[];
}

export interface WorkspaceFile {
  path: string;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
  status: string;
}

export interface WorkspaceFiles {
  files: WorkspaceFile[];
  truncated: boolean;
}

export interface WorkspacePatch {
  section: 'staged' | 'unstaged' | 'untracked';
  kind: 'text' | 'binary' | 'too-large' | 'unavailable';
  text: string;
}

export interface WorkspaceDiff {
  path: string;
  patches: WorkspacePatch[];
}

export type OffloadJobKind = (typeof OFFLOAD_JOB_KINDS)[number];

/**
 * Starts the job that answers this connection's offload methods from the client's exact build: `stim` is its version
 * and `build` its 12-hex build id. The worker runs that build from its engine store, fetching `stim@<stim>` from npm
 * when it is absent: at once with `wait`, else in the background while it refuses with `job-unavailable`. With
 * `pack`, a build npm does not hold, the worker never fetches and answers `job-needs-package` when it lacks the build.
 * Such a build comes as one `package`, the client's `npm pack` tarball, which the worker takes only while its
 * `server.acceptClientBuilds` is true: it answers `{upload}`, takes the bytes as binary messages, and the client then
 * calls `job.start` again with `upload`. `attach` takes over a job whose connection dropped.
 */
interface JobStartPackage {
  /** @pattern ^[A-Za-z0-9._-]{1,200}\.tgz$ */
  name: string;
  /**
   * @asType integer
   * @minimum 1
   * @maximum 268435456
   */
  size: number;
  sha256: Sha256Hex;
}

export type JobStartParams =
  | {
      kind: OffloadJobKind;
      /** @pattern ^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$ */
      stim: string;
      /** @stimPattern STIM_BUILD_ID_PATTERN */
      build: string;
      repo: BuildRepo;
      wait?: boolean;
      /** The job invalidates build inputs after tests and understands checkout admission. */
      sharedArea?: boolean;
      pack?: boolean;
      package?: JobStartPackage;
      upload?: string;
    }
  | { attach: string };

/** `job` once every later message goes to the job; `upload` when the worker waits for the client's package. */
export type JobStartResult = { job: string } | { upload: string };

/**
 * `dropped` once the area is out of use and its deletion has started; otherwise `kept` names why the area stays, and
 * neither is set when the caller has no area of that name here.
 */
export type BuildAreaDropResult = { dropped: true; kept?: never } | { dropped: false; kept?: string };

/** A `.tgz` package of a client-supplied Stim build: its file name, size in bytes and sha256. */
export interface EngineUpdatePackage {
  /** @pattern ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.tgz$ */
  name: string;
  /**
   * @asType integer
   * @minimum 1
   * @maximum 67108864
   */
  size: number;
  sha256: Sha256Hex;
}

/**
 * What `engine.update` installs: an exact stim `version` from the public npm registry, or the
 * `packages` of a client's own build, which the machine takes only while its `server.acceptClientBuilds` is true.
 */
export type EngineUpdateParams =
  | {
      /** @pattern ^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$ */
      version: string;
    }
  | {
      /**
       * @minItems 1
       * @maxItems 8
       */
      packages: EngineUpdatePackage[];
    };

/**
 * An update this server runs. `uploading` waits for the rest of the packages; `installing` runs
 * the machine engine's `engine-select`, whose last `log` lines say how far it got. The connection closes when the job
 * restarts; the new server's `hello` and `engine.update.status` then tell how it ended.
 */
export interface EngineUpdateProgress {
  id: string;
  by: { id: string; name: string };
  target: string;
  state: 'uploading' | 'installing';
  startedAt: string;
  missing: { name: string; offset: NonNegativeInteger }[];
  log: string[];
}

export interface EngineUpdateOutcome {
  at: string;
  target: string;
  ok: boolean;
  message: string;
}

/**
 * Whether this server can update itself, and how. `service` is the `stim service` label it runs under, or
 * null when it does not run as a service and so cannot update itself. `last` is how the last update
 * of that label ended.
 */
export interface EngineUpdateStatus {
  server: { version: string; stimBuild: string | null };
  service: string | null;
  acceptsClientBuilds: boolean;
  running: EngineUpdateProgress | null;
  last: EngineUpdateOutcome | null;
}

/**
 * Where an update this machine asked `machine` for stands: the host's own `engine.update.status`, or why it could not be
 * read (`unreachable`, also while the host restarts), and how much of this machine's build it has sent.
 */
export interface MachineUpdateStatus {
  remote: EngineUpdateStatus | null;
  unreachable: string | null;
  upload: { sent: NonNegativeInteger; total: NonNegativeInteger; error: string | null } | null;
}

export interface HostedSessionRow {
  id: string;
  client: { id: string; name: string };
  platform: HostedDevicePlatform;
  device: string | null;
  app: string | null;
  state: HostedDevicePhase;
  parked: boolean;
  since: string;
  workspace: string;
}

export interface HostedSessionsResult {
  sessions: HostedSessionRow[];
}

export interface HostedSessionStopResult {
  id: string;
  state: 'stopping' | 'stopped';
}

/** @maxLength 8192 */
type AgentExecArg = string;

export interface DeviceHostAgentExecParams {
  session: string;
  driver: 'agent-device' | 'argent';
  /** @maxItems 256 */
  args: AgentExecArg[];
  /**
   * @asType integer
   * @minimum 1000
   * @maximum 600000
   */
  timeoutMs?: number;
  /**
   * Preferred file extension (including leading dot) for commands that produce an output artifact.
   * @pattern ^\.[A-Za-z0-9]{1,8}$
   */
  artifactExt?: string;
}

export const MAX_HOSTED_AGENT_ARTIFACT_BYTES: number = 512 * 1024 * 1024;
export const MAX_HOSTED_AGENT_ARTIFACT_CHUNK_BYTES: number = 2 * 1024 * 1024;

export interface DeviceHostAgentArtifact {
  id: NonEmptyString;
  /**
   * @asType integer
   * @minimum 0
   * @maximum 536870912
   */
  bytes: number;
  sha256: Sha256Hex;
}

export interface DeviceHostAgentArtifactChunkParams {
  session: string;
  id: NonEmptyString;
  offset: NonNegativeInteger;
  /**
   * @asType integer
   * @minimum 1
   * @maximum 2097152
   */
  length: number;
}

export interface DeviceHostAgentArtifactChunkResult {
  base64: string;
  /**
   * @asType integer
   * @minimum 0
   * @maximum 2097152
   */
  bytes: number;
  eof: boolean;
}

export interface DeviceHostAgentArtifactAckParams {
  session: string;
  id: NonEmptyString;
}

export interface DeviceHostAgentRefusal {
  code: string;
  message: string;
  remedy: string;
}

export interface DeviceHostAgentExecResult {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  artifact?: DeviceHostAgentArtifact;
  refusal?: DeviceHostAgentRefusal;
}

/** A web share, as `share.list` lists it; never its URL token or password. */
export interface WebShareRow {
  id: string;
  workspace: string;
  platform: 'ios' | 'android';
  slot: string;
  physical: boolean;
  control: boolean;
  expiresAt: string;
  viewers: number;
  /** How viewers get in: a generated password, one the person set, or the URL alone. */
  auth: 'generated' | 'set' | 'none';
  /** How a separate view-only password was made; null when the share has none. */
  viewAuth: 'generated' | 'set' | null;
  /** The link path the person chose; absent when the link carries a random token. */
  slug?: string;
}

export interface WebShareStartParams {
  workspace: NonEmptyString;
  platform: 'ios' | 'android';
  slot?: SlotName;
  physical?: boolean;
  control?: boolean;
  /**
   * @asType integer
   * @minimum 1
   * @maximum 480
   */
  expiresMinutes?: number;
  /** The URL token to register instead of a generated one, as `stim share --reuse` restarts a stopped share. */
  token?: Base64UrlToken;
  /**
   * The share's exact expiry (an ISO time within the next 480 minutes) instead of `expiresMinutes`.
   * @minLength 20
   * @maxLength 40
   */
  expiresAt?: string;
  /** 8 to 128 characters; never sent back. Without it, and without `passwordless`, the server generates one. */
  password?: SharePassword;
  passwordless?: boolean;
  /** A second, view-only password next to the control one; only with `control` and a password. Never sent back. */
  view?: { password?: SharePassword };
  /**
   * The link path, `/s/<slug>/`, in place of the random token; {@link SHARE_SLUG_PATTERN}, never with `passwordless`.
   * @stimPattern SHARE_SLUG_PATTERN
   * @stimNotEnum RESERVED_SHARE_SLUGS
   */
  slug?: string;
}

export interface Methods {
  'share.start': {
    params: WebShareStartParams;
    result: WebShareRow & {
      url: string;
      password?: string;
      viewPassword?: string;
      warning?: string;
      /** `true` when the server saved the link and passwords for `--reuse` and restarts; an older server omits it. */
      saved?: true;
    };
  };
  'share.stop': {
    params: { workspace: NonEmptyString; id?: NonEmptyString; slot?: SlotName };
    result: { stopped: WebShareRow[] };
  };
  'share.list': {
    params?: Record<string, never>;
    /** `starting` counts the starts not yet answered, which no row shows yet; a server without `share-starting` omits it. */
    result: { shares: WebShareRow[]; starting?: number };
  };
  'presence.publish': { params: PresencePublishParams; result: Record<string, never> };
  'device-host.sessions': { params?: Record<string, never>; result: HostedSessionsResult };
  'device-host.sessions.stop': { params: { session: string }; result: HostedSessionStopResult };
  'machines.update.start': { params: { machine: NonEmptyString }; result: EngineUpdateProgress };
  'machines.update.status': { params: { machine: NonEmptyString }; result: MachineUpdateStatus };
  'engine.update.status': { params?: Record<string, never>; result: EngineUpdateStatus };
  'engine.update': { params: EngineUpdateParams; result: EngineUpdateProgress };
  'engine.update.chunk': {
    params: {
      id: string;
      name: string;
      offset: NonNegativeInteger;
      /** @maxLength 32768 */
      data: string;
    };
    result: EngineUpdateProgress;
  };
  'workspace.files': { params: { workspace: PathText; group: 'changed' | 'untracked' }; result: WorkspaceFiles };
  'workspace.diff': { params: { workspace: PathText; path: PathText }; result: WorkspaceDiff };
  'device-host.runtime.install': {
    params: {
      /**
       * @maxLength 64
       * @pattern ^(iOS )?[0-9]+[.][0-9]+([.][0-9]+)?$
       */
      runtime: string;
    };
    result: { ok: true };
  };
  'device-host.offer': { params: HostedDeviceOfferRequest; result: HostedDeviceOffer };
  'route.setup': { params?: Record<string, never>; result: ServeRoute };
  'device-host.reserve': { params: HostedDeviceRequest; result: HostedDeviceSession };
  'device-host.attach': { params: { session: string } | { attempt: string }; result: HostedDeviceSession };
  'device-host.stop': { params: { session: string }; result: HostedDeviceSession };
  'device-host.app.offer': {
    params: HostedAppOffer;
    result: {
      delivery: HostedAppDelivery;
      missing: { sha256: Sha256Hex; size: NonNegativeInteger; offset: NonNegativeInteger }[];
    };
  };
  'device-host.app.chunk': {
    params: {
      session: string;
      attempt: string;
      sha256: Sha256Hex;
      /** Counts uncompressed bytes, as `size` and the result's `offset` do, with or without `encoding`. */
      offset: NonNegativeInteger;
      /** @maxLength 43692 */
      data: string;
      /** How `data` is compressed under its base64; only one of the host's `hello.appChunkEncodings`. */
      encoding?: 'br';
    };
    result: { offset: NonNegativeInteger };
  };
  'device-host.app.handoff': {
    params: { session: string; attempt: string; build: { handoff: Sha256Hex; sha256: Sha256Hex } };
    result: { files: NonNegativeInteger; bytes: NonNegativeInteger };
  };
  'device-host.app.launch': { params: { session: string; attempt: string }; result: HostedAppLaunch };
  'device-host.app.attach': { params: { session: string; attempt: string }; result: HostedAppLaunch };
  'device-host.app.state': {
    params: { session: string; attempt: string };
    result: { state: 'running' | 'stopped' | 'unknown' };
  };
  'device-host.logs.query': { params: { session: string; cursor?: HostedLogsCursor }; result: HostedLogsPage };
  'device-host.metro.open': {
    params: { session: string; clientMetroPort?: TcpPort };
    result: { port: TcpPort };
  };
  'device-host.metro.ports': {
    params: {
      /** @maxItems 256 */
      ports: TcpPort[];
    };
    result: { busy: number[] };
  };
  'device-host.metro.close': { params: { session: string }; result: { port: null } };
  'device-host.metro.link': { params: { session: string; port?: TcpPort }; result: Record<string, never> };
  'device-host.reverse.set': {
    params: {
      session: string;
      /** @stimMaxItems MAX_REVERSE_PORTS */
      ports: TcpPort[];
    };
    result: { ports: { port: number; workerPort: number }[] };
  };
  'device-host.agent.exec': { params: DeviceHostAgentExecParams; result: DeviceHostAgentExecResult };
  'device-host.agent.artifact.chunk': {
    params: DeviceHostAgentArtifactChunkParams;
    result: DeviceHostAgentArtifactChunkResult;
  };
  'device-host.agent.artifact.ack': { params: DeviceHostAgentArtifactAckParams; result: Record<string, never> };
  'device-host.frames.subscribe': {
    params: { session: string; fps?: FrameFps; maxEdge?: FrameEdge; video?: string[]; deviceFrame?: boolean };
    result: FramesSubscribeResult;
  };
  'device-host.frames.keyframe': { params: KeyframeParams; result: Record<string, never> };
  'device-host.frames.congested': { params: KeyframeParams; result: Record<string, never> };
  'device-host.presence.subscribe': { params: { session: string }; result: { subscription: string } };
  'device-host.unsubscribe': { params: UnsubscribeParams; result: Record<string, never> };
  'device-host.control.begin': { params: { session: string; takeOver?: boolean }; result: ControlBeginResult };
  'device-host.control.end': { params: ControlEndParams; result: Record<string, never> };
  'device-host.input.touch': { params: InputTouchParams; result: Record<string, never> };
  'device-host.input.text': { params: InputTextParams; result: Record<string, never> };
  'device-host.input.scroll': { params: InputScrollParams; result: Record<string, never> };
  'device-host.input.key': { params: InputKeyParams; result: Record<string, never> };
  'device-host.input.button': { params: InputButtonParams; result: Record<string, never> };
  'device-host.input.rotate': { params: InputRotateParams; result: Record<string, never> };
  'device-host.input.posture': { params: InputPostureParams; result: Record<string, never> };
  'device-host.input.window': { params: InputWindowParams; result: Record<string, never> };
  'device-host.input.clipboard.set': { params: InputClipboardSetParams; result: InputClipboardSetResult };
  'device-host.input.clipboard.get': { params: InputClipboardGetParams; result: InputClipboardGetResult };
  hello: { params: HelloParams; result: HelloResult };
  'desktop.authenticate': { params: { proof: Base64UrlToken }; result: { authorized: true } };
  'desktop.reports.get': { params: DesktopReportTarget; result: DesktopReportSnapshot };
  'desktop.reports.subscribe': { params: DesktopReportTarget; result: SubscribeResult };
  'desktop.reports.invalidate': { params?: Record<string, never> | DesktopReportTarget; result: Record<string, never> };
  'desktop.settings.get': { params: { cwd: PathText }; result: SettingsResult };
  'desktop.settings.schema': { params?: Record<string, never>; result: Record<string, unknown> };
  'desktop.settings.write': { params: DesktopSettingsWriteParams; result: DesktopSettingsWriteResult };
  'desktop.logs.subscribe': { params: DesktopLogFilter; result: SubscribeResult };
  'desktop.doctor.run': {
    params: { cwd: PathText; platform?: 'ios' | 'android' };
    result: Record<string, unknown>;
  };
  'desktop.remedy.subscribe': {
    params: { cwd: PathText } & (
      | { action: 'doctor-fix'; platform?: 'ios' | 'android' }
      | { action: 'device-unlock'; platform?: 'ios' | 'android'; slot?: SafeSlotName }
      | { action: 'device-tool'; request: DeviceToolRequest; slot?: SafeSlotName }
    );
    result: SubscribeResult;
  };
  'desktop.machine-access.subscribe': { params: { cwd: PathText; ticket?: Base64UrlToken }; result: SubscribeResult };
  'desktop.stop.subscribe': { params: { cwd: PathText; slot?: SafeSlotName }; result: SubscribeResult };
  'desktop.reload.subscribe': { params: { cwd: PathText; platform?: ReloadPlatform }; result: SubscribeResult };
  'desktop.start.subscribe': {
    params: {
      cwd: PathText;
      remote?: boolean;
      resetCache?: boolean;
      /**
       * @asType integer
       * @minimum 1
       * @maximum 9007199254740991
       */
      waitSeconds?: number;
    };
    result: SubscribeResult;
  };
  'desktop.run.subscribe': {
    params: { cwd: PathText; options: PlatformRunOptions };
    result: SubscribeResult;
  };
  'desktop.plan.get': {
    params: { cwd: PathText; request?: PlanRequestId } & (
      | { platform: 'ios' | 'android'; slot?: SlotName }
      | { platform: 'macos' | 'windows' | 'linux' }
    );
    result: BuildPlanPayload | MacosBuildPlanPayload | WindowsPlanReport | LinuxPlanReport | DesktopPlanRefusal;
  };
  'desktop.plan.cancel': {
    params: { request: PlanRequestId };
    result: { cancelled: boolean; refusal?: DesktopPlanRefusal };
  };
  'desktop.setup.subscribe': {
    params: {
      ticket: Base64UrlToken;
      /**
       * @minLength 1
       * @maxLength 64
       */
      expires: string;
      /**
       * @minItems 1
       * @maxItems 2
       * @uniqueItems true
       */
      capabilities: DesktopSetupCapability[];
    };
    result: SubscribeResult;
  };
  'desktop.setup.answer': {
    params:
      | { journal: Sha256Hex; answer: 'approve' | 'refuse'; capability: DesktopSetupCapability }
      | { journal: Sha256Hex; answer: 'skip'; permission: 'screenRecording' | 'deviceControl' };
    result: Record<string, never>;
  };
  'desktop.build.subscribe': {
    params: { cwd: PathText; options: PlatformBuildOptions };
    result: SubscribeResult;
  };
  'desktop.gc.subscribe': {
    params: { cwd: PathText; dryRun: boolean; pressure?: 'normal' | 'high' | 'critical' };
    result: SubscribeResult;
  };
  'desktop.gc.item.subscribe': {
    params: {
      cwd: PathText;
      item:
        | { kind: 'cache'; dir: PathText }
        | {
            kind: 'archive';
            /** @pattern ^[\w.-]{1,200}$ */
            id: string;
            part?: 'logs' | 'recordings' | 'agentActions';
          }
        | {
            kind: 'runtime';
            /** @pattern ^[A-Za-z0-9][\w.-]{0,199}$ */
            id: string;
          }
        | {
            kind: 'system-image';
            /** @pattern ^system-images;android-\d+;[\w.-]{1,100};[\w.-]{1,50}$ */
            package: string;
          }
        | { kind: 'workspace-outputs' | 'watchman' | 'gradle-daemons' };
    };
    result: SubscribeResult;
  };
  'desktop.worktree.warm.subscribe': {
    params: { cwd: PathText };
    result: SubscribeResult;
  };
  'desktop.worktree.remove.subscribe': {
    params: { cwd: PathText; target?: PathText; force?: boolean };
    result: SubscribeResult;
  };
  'workspaces.subscribe': { params?: Record<string, never>; result: SubscribeResult };
  'workspace.subscribe': { params: WorkspaceRef; result: SubscribeResult };
  'machine.subscribe': { params?: Record<string, never>; result: SubscribeResult };
  'builds.history': { params: WorkspaceRef; result: BuildsHistoryResult };
  'archived.list': { params?: ArchivedListParams; result: ArchivedListResult };
  'worktrees.list': { params?: Record<string, never>; result: { worktrees: WorktreeFacts[] } };
  'maintenance.get': { params?: Record<string, never>; result: { maintenance: MaintenanceStatus | null } };
  'logs.query': { params: LogFilter; result: LogsQueryResult };
  'logs.subscribe': { params: LogFilter; result: SubscribeResult };
  'stats.get': { params?: WorkspaceParams; result: StatsResult };
  'settings.get': { params?: WorkspaceParams; result: SettingsResult };
  'settings.schema': { params?: Record<string, never>; result: Record<string, unknown> };
  'settings.write': { params: SettingsWriteParams; result: DesktopSettingsWriteResult };
  'frames.subscribe': { params: FrameTarget; result: FramesSubscribeResult };
  'frames.keyframe': { params: KeyframeParams; result: Record<string, never> };
  'frames.seek': { params: FramesSeekParams; result: FramesSeekResult };
  'frames.live': { params: FramesLiveParams; result: Record<string, never> };
  'replay.range': { params: ReplayTarget; result: ReplayRange };
  'archive.detail': { params: ArchiveDetailParams; result: ArchiveDetailResult };
  'replay.keyframe': { params: ReplayKeyframeParams; result: ReplayKeyframe };
  'recording.set': { params: RecordingSetParams; result: RecordingSetResult };
  'build.plan': { params: BuildPlanParams; result: BuildPlanResult };
  'machine.get': { params?: Record<string, never>; result: MachineUsage };
  'machine.history': { params?: MachineHistoryParams; result: MachineHistory };
  'machine.details': { params?: Record<string, never>; result: MachineDetails };
  unsubscribe: { params: UnsubscribeParams; result: Record<string, never> };
  action: { params: ActionParams; result: ActionResult };
  'control.begin': { params: ControlBeginParams; result: ControlBeginResult };
  'control.end': { params: ControlEndParams; result: Record<string, never> };
  'input.touch': { params: InputTouchParams; result: Record<string, never> };
  'input.text': { params: InputTextParams; result: Record<string, never> };
  'input.button': { params: InputButtonParams; result: Record<string, never> };
  'input.rotate': { params: InputRotateParams; result: Record<string, never> };
  'input.posture': { params: InputPostureParams; result: Record<string, never> };
  'input.simulator': { params: InputSimulatorParams; result: SimulatorOptions };
  'input.scroll': { params: InputScrollParams; result: Record<string, never> };
  'input.key': { params: InputKeyParams; result: Record<string, never> };
  'input.window': { params: InputWindowParams; result: Record<string, never> };
  'input.clipboard.set': { params: InputClipboardSetParams; result: InputClipboardSetResult };
  'input.clipboard.get': { params: InputClipboardGetParams; result: InputClipboardGetResult };
  'device.rename': { params: DeviceRenameParams; result: DeviceRenameResult };
  'push.register': { params: PushRegisterParams; result: Record<string, never> };
  'push.unregister': { params?: Record<string, never>; result: Record<string, never> };
  'notifications.list': { params?: NotificationsListParams; result: NotificationsListResult };
  'build.offer': { params: BuildOfferParams; result: BuildOfferResult };
  'build.sync': { params: BuildSyncParams; result: BuildSyncResult };
  'build.fingerprint': { params: BuildFingerprintParams; result: Record<string, never> };
  'build.start': { params: BuildStartParams; result: BuildJobParams };
  'build.cancel': { params: BuildJobParams; result: Record<string, never> };
  'build.artifact': { params: BuildJobParams; result: BuildArtifactResult };
  'build.cached-artifact': {
    params: BuildCachedArtifactParams;
    result: CachedBuildArtifact | null;
  };
  'build.attach': { params: BuildJobParams; result: BuildAttachResult };
  /** `slot` also waits for a free slot when the offer had one, for a client that cannot run elsewhere. */
  'area.wait': { params: { repo: BuildRepo; slot?: boolean }; result: { waiting: string | null } };
  'test.offer': {
    params: { repo: BuildRepo; kind?: string; runner?: 'cargo' | 'nextest'; slot?: 'build' };
    result: TestOfferResult;
  };
  'test.start': { params: TestStartParams; result: BuildJobParams };
  'test.cancel': { params: BuildJobParams; result: Record<string, never> };
  'job.start': { params: JobStartParams; result: JobStartResult };
  'build.area.drop': { params: { repo: BuildAreaDropRepo }; result: BuildAreaDropResult };
}

export type ClientRequest = {
  [M in Method]: { id: RequestId; method: M } & Pick<Methods[M], 'params'>;
}[Method];

export const BUILD_REFUSAL_REASONS = ['capacity', 'draining', 'access', 'attached'] as const;
export type BuildRefusalReason = (typeof BUILD_REFUSAL_REASONS)[number];

export interface ProtocolError {
  code: ErrorCode;
  message: string;
  reason?: BuildRefusalReason;
}

export type ServerResponse =
  | { id: RequestId; result: Methods[Method]['result'] }
  | { id: RequestId | null; error: ProtocolError };

/** One CPU and memory series of {@link UsageHistory}: `cpuPercent` is ps %CPU, where 100 is one core. */
export interface UsageSeries {
  cpuPercent: (number | null)[];
  memoryMb: (number | null)[];
}

/** A simulator's or emulator's series; `id` is its UDID or AVD name, as its machine owner names it. */
export interface DeviceUsageSeries extends UsageSeries {
  kind: 'simulator' | 'emulator';
  id: string;
  workspace: string | null;
  slot?: string;
}

/**
 * The last 10 minutes of CPU and memory the server read from status payloads while a client was connected, in slots
 * of `intervalMs`, oldest first: point `i` of `n` is at `endAt - (n - 1 - i) * intervalMs`, null where no payload
 * fell in its slot. An environment's series sums every machine owner of that `workspace`, an environment `path`.
 */
export interface UsageHistory {
  intervalMs: Integer;
  endAt: Integer;
  environments: (UsageSeries & { workspace: string })[];
  devices: DeviceUsageSeries[];
}

/**
 * Records for a `logs.subscribe` subscription: first the last `tail` matching records, then new ones as
 * they arrive. An archive subscription sends its matching records, then `logs-ended`.
 */
export interface LogsEvent {
  event: 'logs';
  subscription: string;
  records: LogRecord[];
}

/** All matching archived log records were sent; the subscription has been released. */
export interface LogsEndedEvent {
  event: 'logs-ended';
  subscription: string;
}

/** A subscription ended because its source failed or the client fell behind; the client may resubscribe. */
export interface ErrorEvent {
  platform?: Platform;
  slot?: string;
  event: 'error';
  subscription: string;
  error: ProtocolError;
}

/** A frame of the device's screen, sent when the screen changed, at most `fps` times a second. */
/** Installed device artwork rasterized on the Mac; layers contain PNG bytes, never a local path. */
export interface DeviceFrameArtwork {
  /** @exclusiveMinimum 0 */
  width: number;
  /** @exclusiveMinimum 0 */
  height: number;
  aperture: {
    x: NonNegativeNumber;
    y: NonNegativeNumber;
    /** @exclusiveMinimum 0 */
    width: number;
    /** @exclusiveMinimum 0 */
    height: number;
  };
  cornerRadius: NonNegativeNumber;
  quarterTurns: QuarterTurns;
  background: Base64Data;
  foreground: Base64Data;
}

export interface DeviceFrameEvent {
  platform?: Platform;
  slot?: string;
  event: 'device-frame';
  subscription: string;
  artwork: DeviceFrameArtwork | null;
}

export interface MacosWindow {
  id: NonNegativeInteger;
  title: string;
  frame: { x: number; y: number; width: NonNegativeNumber; height: NonNegativeNumber };
}

/**
 * Sent after subscribing and when the captured window, window list or pin mode changes. `pinned` is true while
 * `input.window` pins the view to `current`, and false while following the front window.
 */
export interface MacosWindowsEvent {
  event: 'macos-windows';
  subscription: string;
  current: MacosWindow | null;
  windows: MacosWindow[];
  pinned: boolean;
}

export interface DuoFramePose {
  /** @format uuid */
  revision: string;
  screenID: Uint32;
  /**
   * @minimum 0
   * @maximum 180
   */
  angle: number;
  /**
   * @asType integer
   * @minimum 1
   * @maximum 4
   */
  orientation: number;
}

export interface FrameEvent {
  event: 'frame';
  subscription: string;
  platform: Platform;
  slot: string;
  mime: 'image/jpeg';
  width: Integer;
  height: Integer;
  capturedAt: IsoDateTime;
  /** Base64-encoded image bytes. */
  data: Base64Data;
  /**
   * An iPhone Duo's or Android foldable emulator's posture. A Duo reports the panel it lit: the cover when
   * folded, the inner panel when unfolded. An emulator with a hinge reports `folded` while it shows only its
   * outer display, and `unfolded` otherwise, including half open.
   */
  posture?: 'folded' | 'unfolded';
  /** Clockwise artwork rotation captured with this frame. */
  artworkTurns?: QuarterTurns;
  duo?: DuoFramePose;
}

/**
 * Captures for a `frames.subscribe` subscription are slow or a timed-out capture is being retried; the
 * client keeps showing its last frame. Followed by `delayed: false` once captures recover. `reason` says why
 * frames stopped when the server knows, such as a locked iPhone or one another app captures.
 */
export interface FrameDelayedEvent {
  platform?: Platform;
  slot?: string;
  event: 'frame-delayed';
  subscription: string;
  delayed: boolean;
  reason?: string;
}

/** A point or rectangle as fractions 0-1 of the screen, in the orientation the agent measured it. */
export interface PresencePoint {
  x: number;
  y: number;
}

export interface PresenceRect extends PresencePoint {
  width: NonNegativeNumber;
  height: NonNegativeNumber;
}

/** A completed agent gesture, replayed by the client over `durationMs`. */
export interface PresenceGesture {
  kind: 'tap' | 'swipe';
  from: PresencePoint;
  to?: PresencePoint;
  durationMs: NonNegativeNumber;
  /** The element the agent acted on, when its last snapshot's rect for it contains the point. */
  target?: PresenceRect;
}

/** A human finger on the device: `x` and `y` are fractions of the upright screen, as `input.touch`'s. */
export interface PresenceTouch {
  phase: TouchPhase;
  x: number;
  y: number;
  /** A second finger, when the input carries one. */
  second?: PresencePoint;
  display?: NonNegativeInteger;
  /** Epoch milliseconds on the device's machine. */
  at: number;
}

/** One source of input on a device. `color` is a palette index 0-7: 0 is the host's, 1 the agent's. */
export interface PresenceParticipant {
  id: string;
  kind: 'viewer' | 'host' | 'agent';
  name: string;
  /**
   * @asType integer
   * @minimum 0
   * @maximum 7
   */
  color: number;
  /** A viewer that cannot send input. */
  viewOnly?: true;
  /** Null when the participant left; absent when only its name or color changed. */
  touch?: PresenceTouch | null;
  gesture?: PresenceGesture;
}

/** Participants of a `presence: true` subscription's device that changed, oldest change first; the first lists all. */
export interface PresenceEvent {
  event: 'presence';
  subscription: string;
  participants: PresenceParticipant[];
}

/**
 * `stim agent-device` reporting an agent-device command on a workspace device, over the local Unix socket only:
 * `start` when it runs, `end` when it exits with the gesture it performed, if any.
 */
export interface PresencePublishParams {
  workspace: NonEmptyString;
  platform: 'ios' | 'android';
  slot?: SlotName;
  physical?: boolean;
  /** @pattern ^[a-z][a-z0-9-]{0,31}$ */
  command: string;
  phase: 'start' | 'end';
  gesture?: PresenceGesture;
}

export const CONTROL_END_REASONS = ['idle', 'taken-over', 'device-gone', 'forbidden', 'failed'] as const;

/**
 * The server ended a control session: no input for 5 minutes, another client took the device over, the device
 * stopped or changed owner, the device lost `control`, or input could not reach the device.
 */
export interface ControlEndedEvent {
  platform?: ControlPlatform;
  slot?: string;
  event: 'control-ended';
  session: string;
  reason: (typeof CONTROL_END_REASONS)[number];
  message: string;
}

/** A notification the server just logged, sent to each connection that sent `notifications.list`. */
export interface NotificationEvent {
  event: 'notification';
  log: string;
  notification: NotificationEntry;
}

/**
 * A build job's progress: a `phase` line, a build-log `record`, or, last, its `outcome`. The job ends with the
 * connection that started it.
 */
export interface BuildProgressEvent {
  event: 'build.progress';
  job: string;
  phase?: string;
  msg?: string;
  record?: Record<string, unknown>;
  outcome?: BuildJobOutcome;
}

/** Progress chunks from a private Desktop stop, before its terminal event. */
export interface DesktopStopProgressEvent {
  event: 'desktop-stop-progress';
  subscription: string;
  stream: 'stdout' | 'stderr';
  message: string;
}

/** The stop's CLI-compatible JSON, exit status and human summary or refusal. */
export interface DesktopStopEndedEvent {
  event: 'desktop-stop-ended';
  subscription: string;
  exitCode: 0 | 1;
  stdout: string;
  message: string;
}

/** Progress chunks from a private Desktop reload, before its terminal event. */
export interface DesktopReloadProgressEvent {
  event: 'desktop-reload-progress';
  subscription: string;
  stream: 'stdout' | 'stderr';
  message: string;
}

/** The reload's CLI-compatible JSON, exit status and human summary or refusal. */
export interface DesktopReloadEndedEvent {
  event: 'desktop-reload-ended';
  subscription: string;
  exitCode: 0 | 1;
  stdout: string;
  message: string;
}

/** Progress chunks from a private Desktop start, before its terminal event. */
export interface DesktopStartProgressEvent {
  event: 'desktop-start-progress';
  subscription: string;
  stream: 'stdout' | 'stderr';
  message: string;
}

/** The start's CLI-compatible JSON, exit status and human summary or refusal. */
export interface DesktopStartEndedEvent {
  event: 'desktop-start-ended';
  subscription: string;
  exitCode: 0 | 1;
  stdout: string;
  message: string;
}

interface NativeRunOptions {
  /**
   * @minLength 1
   * @maxLength 1024
   * @pattern ^[^\u0000]+$
   */
  slot?: string;
  metroCheck?: boolean;
  buildCache?: boolean;
  /**
   * @minLength 1
   * @maxLength 1024
   * @pattern ^[^\u0000]+$
   */
  remoteBuild?: string;
  /**
   * @minLength 1
   * @maxLength 1024
   * @pattern ^[^\u0000]+$
   */
  remote?: string;
  /**
   * @minLength 1
   * @maxLength 1024
   * @pattern ^[^\u0000]+$
   */
  device?: string | boolean;
  /**
   * @minLength 1
   * @maxLength 1024
   * @pattern ^[^\u0000]+$
   */
  wait?: string | boolean;
  /**
   * @minLength 1
   * @maxLength 1024
   * @pattern ^[^\u0000]+$
   */
  easProfile?: string;
}

/** Artifact-only selectors shared by the in-process API and private Desktop transport. */
export type PlatformBuildOptions =
  | {
      platform: 'ios';
      /**
       * @minLength 1
       * @maxLength 1024
       * @pattern ^[^\u0000]+$
       */
      configuration?: string;
      /**
       * @minLength 1
       * @maxLength 1024
       * @pattern ^[^\u0000]+$
       */
      scheme?: string;
      /** Defaults to the host simulator architecture in every configuration; `all` builds every architecture. */
      arch?: 'arm64' | 'x86_64' | 'all';
      buildCache?: boolean;
      /**
       * @minLength 1
       * @maxLength 1024
       * @pattern ^[^\u0000]+$
       */
      remoteBuild?: string;
    }
  | {
      platform: 'android';
      /**
       * @minLength 1
       * @maxLength 1024
       * @pattern ^[^\u0000]+$
       */
      variant?: string;
      abi?: 'arm64-v8a' | 'armeabi-v7a' | 'x86' | 'x86_64' | 'all';
      buildCache?: boolean;
      /**
       * @minLength 1
       * @maxLength 1024
       * @pattern ^[^\u0000]+$
       */
      remoteBuild?: string;
    }
  | {
      platform: 'macos';
      /**
       * @minLength 1
       * @maxLength 1024
       * @pattern ^[^\u0000]+$
       */
      configuration?: string;
      /**
       * @minLength 1
       * @maxLength 1024
       * @pattern ^[^\u0000]+$
       */
      remoteBuild?: string;
    };

/** Build, install and launch selectors shared by the in-process API and private Desktop transport. */
export type PlatformRunOptions =
  | (NativeRunOptions & {
      platform: 'ios';
      /**
       * @minLength 1
       * @maxLength 1024
       * @pattern ^[^\u0000]+$
       */
      configuration?: string;
      /**
       * @minLength 1
       * @maxLength 1024
       * @pattern ^[^\u0000]+$
       */
      scheme?: string;
      /**
       * @minLength 1
       * @maxLength 1024
       * @pattern ^[^\u0000]+$
       */
      deviceType?: string;
      /**
       * @minLength 1
       * @maxLength 1024
       * @pattern ^[^\u0000]+$
       */
      runtime?: string;
      /**
       * @minLength 1
       * @maxLength 1024
       * @pattern ^[^\u0000]+$
       */
      simulatorApp?: string;
    })
  | (NativeRunOptions & {
      platform: 'android';
      /**
       * @minLength 1
       * @maxLength 1024
       * @pattern ^[^\u0000]+$
       */
      variant?: string;
      /**
       * @minLength 1
       * @maxLength 1024
       * @pattern ^[^\u0000]+$
       */
      systemImage?: string;
      /**
       * @minLength 1
       * @maxLength 1024
       * @pattern ^[^\u0000]+$
       */
      deviceProfile?: string;
    })
  | {
      platform: 'macos' | 'windows' | 'linux';
      /**
       * @minLength 1
       * @maxLength 1024
       * @pattern ^[^\u0000]+$
       */
      configuration?: string;
      /**
       * @minLength 1
       * @maxLength 1024
       * @pattern ^[^\u0000]+$
       */
      remoteBuild?: string;
      /**
       * @minLength 1
       * @maxLength 1024
       * @pattern ^[^\u0000]+$
       */
      remote?: string;
    }
  | { platform: 'web'; headed?: boolean };

/** Progress from a private Desktop platform run, before its terminal event. */
export interface DesktopRunProgressEvent {
  event: 'desktop-run-progress';
  subscription: string;
  stream: 'stdout' | 'stderr';
  message: string;
}

/** The run's typed API result or refusal, exit status and summary. */
export interface DesktopRunEndedEvent {
  event: 'desktop-run-ended';
  subscription: string;
  exitCode: 0 | 1;
  stdout: string;
  message: string;
}

/** Progress from a private Desktop artifact build, before its terminal event. */
export interface DesktopBuildProgressEvent {
  event: 'desktop-build-progress';
  subscription: string;
  stream: 'stdout' | 'stderr';
  message: string;
}

/** The build's typed API result or refusal, exit status and summary. */
export interface DesktopBuildEndedEvent {
  event: 'desktop-build-ended';
  subscription: string;
  exitCode: 0 | 1;
  stdout: string;
  message: string;
}

/** A Desktop-approved setup's journal after each write, and the grant it is asking the person about. */
export interface DesktopSetupProgressEvent {
  event: 'desktop-setup-progress';
  subscription: string;
  journal: SetupJournal;
  asking: SetupCapability | null;
}

/** The setup's exit code (as `stim-server setup` exits) and its `--json` payload, null when it printed none. */
export interface DesktopSetupEndedEvent {
  event: 'desktop-setup-ended';
  subscription: string;
  exitCode: Integer;
  output: unknown;
}

/** Progress from private Desktop garbage collection, before its terminal event. */
export interface DesktopGcProgressEvent {
  event: 'desktop-gc-progress';
  subscription: string;
  stream: 'stdout' | 'stderr';
  message: string;
}

/** The GC JSON report or typed refusal, exit status and summary. */
export interface DesktopGcEndedEvent {
  event: 'desktop-gc-ended';
  subscription: string;
  exitCode: 0 | 1;
  stdout: string;
  message: string;
}

/** Progress from private Desktop worktree removal, before its terminal event. */
export interface DesktopWorktreeRemoveProgressEvent {
  event: 'desktop-worktree-remove-progress';
  subscription: string;
  stream: 'stdout' | 'stderr';
  message: string;
}

/** The removal result or typed refusal, exit status and summary. */
export interface DesktopWorktreeRemoveEndedEvent {
  event: 'desktop-worktree-remove-ended';
  subscription: string;
  exitCode: 0 | 1;
  stdout: string;
  message: string;
}

/** Progress from private Desktop worktree warming, before its terminal event. */
export interface DesktopWorktreeWarmProgressEvent {
  event: 'desktop-worktree-warm-progress';
  subscription: string;
  stream: 'stdout' | 'stderr';
  message: string;
}

/** The warming result or typed refusal, exit status and summary. */
export interface DesktopWorktreeWarmEndedEvent {
  event: 'desktop-worktree-warm-ended';
  subscription: string;
  exitCode: 0 | 1;
  stdout: string;
  message: string;
}

/** Progress from a private Desktop machine-access request. */
export interface DesktopMachineAccessProgressEvent {
  event: 'desktop-machine-access-progress';
  subscription: string;
  stream: 'stdout' | 'stderr';
  message: string;
}

/** The machine-access report or typed refusal after cleanup completes. */
export interface DesktopMachineAccessEndedEvent {
  event: 'desktop-machine-access-ended';
  subscription: string;
  exitCode: 0 | 1;
  stdout: string;
  message: string;
}

export type DeviceToolRequest =
  | {
      tool: 'location';
      platform: 'ios' | 'android';
      /** @maxLength 256 */
      set: string;
    }
  | { tool: 'location'; platform: 'ios' | 'android'; clear: true }
  | {
      tool: 'permission';
      platform: 'ios' | 'android';
      action: 'grant' | 'revoke' | 'reset';
      /** @maxLength 1024 */
      service: string;
    }
  | {
      tool: 'push';
      platform: 'ios';
      /** @maxLength 65536 */
      payload: string;
    }
  | { tool: 'network'; platform: 'android'; state: 'on' | 'off' };

export interface DesktopRemedyProgressEvent {
  event: 'desktop-remedy-progress';
  subscription: string;
  stream: 'stdout' | 'stderr';
  message: string;
}

export interface DesktopRemedyEndedEvent {
  event: 'desktop-remedy-ended';
  subscription: string;
  exitCode: 0 | 1;
  stdout: string;
  message: string;
}

/**
 * Sent on a `device-host.metro.link` connection when the host pairs it with one Metro stream; binary frames follow.
 * Only device-host links receive it, so it is not a `ServerEvent`.
 */
export interface MetroLinkOpenEvent {
  event: 'device-host.metro.link.open';
}

export type ServerEvent =
  | DesktopRemedyProgressEvent
  | DesktopRemedyEndedEvent
  | DesktopMachineAccessProgressEvent
  | DesktopMachineAccessEndedEvent
  | DesktopWorktreeWarmProgressEvent
  | DesktopWorktreeWarmEndedEvent
  | DesktopWorktreeRemoveProgressEvent
  | DesktopWorktreeRemoveEndedEvent
  | DesktopGcProgressEvent
  | DesktopGcEndedEvent
  | DesktopBuildProgressEvent
  | DesktopBuildEndedEvent
  | DesktopSetupProgressEvent
  | DesktopSetupEndedEvent
  | DesktopRunProgressEvent
  | DesktopRunEndedEvent
  | DesktopStartProgressEvent
  | DesktopStartEndedEvent
  | DesktopReloadProgressEvent
  | DesktopReloadEndedEvent
  | DesktopStopProgressEvent
  | DesktopStopEndedEvent
  | DesktopReportEvent
  | BuildProgressEvent
  | TestOutputEvent
  | TestExitEvent
  | NotificationEvent
  | WorkspacesEvent
  | WorkspaceEvent
  | MachineEvent
  | LogsEvent
  | LogsEndedEvent
  | FrameEvent
  | DeviceFrameEvent
  | MacosWindowsEvent
  | FrameDelayedEvent
  | PresenceEvent
  | ReplayEndedEvent
  | ErrorEvent
  | ControlEndedEvent;

export type ServerMessage = ServerResponse | ServerEvent;

export type ServeRoute =
  | { state: 'routed'; port: number }
  | { state: 'funneled'; ports: number[]; port: number }
  | { state: 'missing'; port: number }
  | { state: 'unknown'; reason: string; port: number };
