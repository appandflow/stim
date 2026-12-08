import chalk from 'chalk';
import type { StimContext } from '@stim-cli/core';
import { throwIfCancelled } from '../cancellation.ts';
import { phaseLine } from '../command-output.ts';
import { buildPlacementRecord, type PlacementRecord } from '../placement-log.ts';
import type { ArtifactRun } from './acquire-artifact.ts';
import { BuildSlotCapacityError } from './build-slots.ts';
import { buildOnEas, type EasFallbackBuild } from './eas-build.ts';
import { runCancellationSignal } from './native-run.ts';

export type EasFallbackAdmission =
  | { kind: 'slot'; slotWaitMs?: number }
  | { kind: 'wait' }
  | { kind: 'eas'; build: Extract<EasFallbackBuild, { ok: true }>; reason: string };

/**
 * remote.easBuildFallback at build admission: takes a build slot when one is free now; else builds on EAS Build with
 * `profile` and says so in one line. `wait` sends the run to the usual slot queue: the slot probe failed for another
 * reason, or EAS could not build it.
 */
export async function admitOrBuildOnEas({
  run,
  context,
  root,
  platform,
  profile,
  maxBuilds,
  why,
  phase,
  note,
  record,
}: {
  run: ArtifactRun;
  context: StimContext;
  root: string;
  platform: 'ios' | 'android';
  profile: string;
  maxBuilds: number;
  /** Why no remote machine builds it, such as the reason each one declined. */
  why: string;
  phase: (name: string, text: string) => void;
  note: (line: string) => void;
  record: (entry: PlacementRecord) => void;
}): Promise<EasFallbackAdmission> {
  const signal = runCancellationSignal(context) ?? context.signal;
  try {
    const slot = await run.takeBuildSlot({ signal, automatic: true, ceilingMs: 0 });
    return { kind: 'slot', slotWaitMs: slot.slotWaitMs };
  } catch (error) {
    throwIfCancelled(signal, platform === 'ios' ? 'iOS build' : 'Android build');
    if (!(error instanceof BuildSlotCapacityError)) return { kind: 'wait' };
  }
  const reason = `no free build slot here (concurrency.maxBuilds ${maxBuilds}); ${why}`;
  phase('build', `${reason} -> building on EAS Build with profile ${profile} (remote.easBuildFallback)`);
  const built = await buildOnEas({ context, root, platform, profile, note, isExpo: true, env: context.env, signal });
  if (!built.ok) {
    note(
      chalk.yellow(
        phaseLine('build', `EAS Build fallback stopped: ${built.message} -> waiting for a build slot here`),
      ),
    );
    return { kind: 'wait' };
  }
  record(
    buildPlacementRecord({
      platform,
      buildMachine: 'auto',
      chose: {
        machine: 'eas',
        reason: `${reason}; ${built.started ? 'built' : 'reused'} EAS build ${built.buildId} of profile ${profile} (remote.easBuildFallback)`,
      },
    }),
  );
  return { kind: 'eas', build: built, reason };
}
