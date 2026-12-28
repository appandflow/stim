import { apkSim, apkSimInteraction } from './apksim.ts';
import type { EvalCase } from '../types.ts';
import { androidFirstLaunch } from './android-first-launch.ts';
import { cacheMiss } from './cache-miss.ts';
import { concurrentBuild } from './concurrent-build.ts';
import { deviceSigning } from './device-signing.ts';
import { firstLaunch } from './first-launch.ts';
import { freeDisk } from './free-disk.ts';
import { gcDeletedSimulator } from './gc-deleted-simulator.ts';
import { hookWorktreeCleanup } from './hook-worktree-cleanup.ts';
import { lowDisk } from './low-disk.ts';
import { godotProject } from './godot-project.ts';
import { macosBatchRefusal } from './macos-batch-refusal.ts';
import { macosFirstRun } from './macos-first-run.ts';
import { macosLockedHost } from './macos-locked-host.ts';
import { ownDevice } from './own-device.ts';
import { refusal } from './refusal.ts';
import { remoteMachineInvalid } from './remote-machine-invalid.ts';
import { removeWorktree } from './remove-worktree.ts';
import { runtimeError } from './runtime-error.ts';
import { shareActivation } from './share-activation.ts';
import { shareLink } from './share-link.ts';
import { sharedStimd } from './shared-stimd.ts';
import { teamSimulator } from './team-simulator.ts';
import { verifyAndStop } from './verify-and-stop.ts';
import { webDrive } from './web-drive.ts';
import { WEBSITE_CASES } from './website-prompts.ts';

export const CASES: EvalCase[] = [
  firstLaunch,
  refusal,
  freeDisk,
  lowDisk,
  runtimeError,
  deviceSigning,
  ownDevice,
  apkSim,
  apkSimInteraction,
  webDrive,
  verifyAndStop,
  removeWorktree,
  concurrentBuild,
  androidFirstLaunch,
  hookWorktreeCleanup,
  shareLink,
  shareActivation,
  teamSimulator,
  remoteMachineInvalid,
  macosFirstRun,
  macosBatchRefusal,
  macosLockedHost,
  godotProject,
  cacheMiss,
  gcDeletedSimulator,
  sharedStimd,
  ...WEBSITE_CASES,
];
