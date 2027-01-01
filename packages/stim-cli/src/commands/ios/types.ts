import type { InstalledLaunch } from '../native-runtime.ts';
import type { BuildMissReason } from '@stim-cli/core/state';
import type { LaunchErrorRecord } from '../../command-output.ts';
import type { LeaseFacts } from '../../engine/device-lease-run.ts';
import type { RecordedBuildRequest } from '../../engine/recorded-build.ts';

export interface DeviceLike {
  deviceName?: string | null;
  name?: string | null;
  avdName?: string | null;
  deviceType?: string | null;
  runtime?: string | null;
  owned?: boolean;
  adopted?: boolean;
  adoptionPending?: boolean;
  parkedCacheKey?: string;
  schemeApprovals?: string[];
}

export interface IosBootLike {
  ok?: boolean;
  failed?: boolean;
  udid?: string;
  reason?: string;
  code?: string;
  remedy?: string;
}

export interface PodStateLike {
  hasPodfile?: boolean;
  lockText?: unknown;
  manifestText?: unknown;
}

export interface PodVerdictLike {
  stale?: boolean;
  reason?: string;
  noPods?: boolean;
}

export interface RemoteUploadLike {
  uploaded?: boolean;
  timedOut?: boolean;
  failed?: string | null;
}

import type { ManifestFailure } from '../../engine/launch-verify.ts';

export interface VerifyLaunchResultLike {
  record?: Record<string, unknown>;
  readiness?: 'ready' | 'timed-out' | 'error';
  verified?: boolean;
  skipped?: boolean;
  requested?: boolean;
  unattributed?: boolean;
  manifestFailure?: ManifestFailure;
  compileErrors?: LaunchErrorRecord[];
  fatal?: boolean;
  processAlive?: boolean | null;
  errors?: LaunchErrorRecord[];
  waitedMs?: number;
  jsRunning?: boolean;
}

export interface IosCommandOptions {
  remoteBuild?: string;
  slot?: string;
  json?: boolean;
  metroCheck?: boolean;
  buildCache?: boolean;
  configuration?: string;
  scheme?: string;
  easProfile?: string;
  recordedBuild?: RecordedBuildRequest;
  /** Launch this bundle id as already installed on the owned simulator: no build and no install. */
  installedApp?: InstalledLaunch;
  expectedDevice?: string;
  cleanAppState?: boolean;
  deviceType?: string;
  runtime?: string;
  installRuntime?: boolean;
  simulatorApp?: string;
  device?: string | boolean;
  remote?: string;
  wait?: string | boolean;
  waitConflict?: boolean;
  plan?: boolean;
}

export interface WaitedForBuild {
  pid?: number | null;
  ms?: number;
}

export interface FailArgs {
  retainedClaimRoots?: string[];
  setup?: boolean;
  code: string;
  message?: string | null;
  remedy?: string | null;
  lines?: string[];
  logPath?: string | null;
  build?: BuildFailureFields | null;
  lease?: LeaseFacts | null;
}

export interface BuildFailureFields {
  buildMachine?: string;
  builtOn?: string;
  missReason?: BuildMissReason | null;
  diagnostics?: readonly unknown[] | null;
  fingerprint?: string | null;
  cacheKey?: string | null;
  cacheHit?: boolean | string;
  cacheSkipped?: boolean;
  appPath?: string | null;
  bundleId?: string | null;
  offloadFallback?: string | null;
}
