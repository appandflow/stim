import type { EvalCase } from '../types.ts';
import { androidFirstLaunch } from './android-first-launch.ts';
import { cacheMiss } from './cache-miss.ts';
import { concurrentBuild } from './concurrent-build.ts';
import { deviceSigning } from './device-signing.ts';
import { firstLaunch } from './first-launch.ts';
import { freeDisk } from './free-disk.ts';
import { hookWorktreeCleanup } from './hook-worktree-cleanup.ts';
import { macosFirstRun } from './macos-first-run.ts';
import { missingSimulator } from './missing-simulator.ts';
import { ownDevice } from './own-device.ts';
import { refusal } from './refusal.ts';
import { remoteMachineInvalid } from './remote-machine-invalid.ts';
import { removeWorktree } from './remove-worktree.ts';
import { runtimeError } from './runtime-error.ts';
import { shareLink } from './share-link.ts';
import { teamSimulator } from './team-simulator.ts';
import { verifyAndStop } from './verify-and-stop.ts';
import { WEBSITE_CASES } from './website-prompts.ts';

export const CASES: EvalCase[] = [
  firstLaunch,
  refusal,
  freeDisk,
  runtimeError,
  deviceSigning,
  ownDevice,
  verifyAndStop,
  removeWorktree,
  concurrentBuild,
  androidFirstLaunch,
  hookWorktreeCleanup,
  shareLink,
  teamSimulator,
  remoteMachineInvalid,
  missingSimulator,
  macosFirstRun,
  cacheMiss,
  ...WEBSITE_CASES,
];
