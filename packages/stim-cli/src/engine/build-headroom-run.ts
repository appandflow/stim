import type { StimContext } from '@stim-cli/core';
import chalk from 'chalk';
import { readBuildLedger, type BuildLedgerPlatform } from '@stim-cli/core/state';
import { phaseLine } from '../command-output.ts';
import { runGcThroughStimd } from '../daemon/client.ts';
import { diskThresholds, volumeThresholds } from '../daemon/pressure.ts';
import { readVolumeSpaceAsync, type VolumeSpace } from '../stimd/passes/budget.ts';
import { PLUGIN_PROJECT_ID, pluginProjectAt } from '../integrations/plugin-projects.ts';
import { bundledProjectIds, projectRegistry } from '../integrations/projects.ts';
import { formatSpace } from '../status.ts';
import { loadConfig } from '../workspace/config.ts';
import { detectIsExpo } from '../workspace/project-files.ts';
import { gitCommonDir, repoRoot } from '../workspace/worktree.ts';
import { statsProjectKey } from './stats.ts';
import { runCancellationSignal } from './native-run.ts';
import { setBuildBytes } from './build-bytes.ts';
import { estimateBuildBytes, type BuildEstimate, type BuildProjectType } from './build-headroom.ts';

const MB = 1024 ** 2;
const HEADROOM_MS = 60_000;
const REMEASURE_MS = 5_000;

export class BuildHeadroomRefusal extends Error {
  readonly code = 'STIM_BUILD_HEADROOM';
  readonly remedy =
    'Free space on the build volume, then retry. Run `stim gc --dry-run` to see what `stim gc` would delete, and ask the user before deleting anything.';
}

function buildProjectType(root: string, platform: BuildLedgerPlatform): BuildProjectType {
  if (platform === 'macos' || platform === 'windows' || platform === 'linux') return 'native';
  const selected = platform === 'ios' ? projectRegistry.selectIos(root) : projectRegistry.selectAndroid(root);
  const id = 'id' in selected ? selected.id : null;
  // @ref LLP 0023#project-plugin-manifest-data -- a plugin build takes the headroom of the plugin that serves it
  if (id === PLUGIN_PROJECT_ID)
    return pluginProjectAt(root, bundledProjectIds(), { target: platform })?.project.headroomGb ?? 'native';
  if (id === 'react-native') return detectIsExpo(root) ? 'expo' : 'react-native';
  return 'native';
}

export interface BuildHeadroom {
  /** Before a local compile: makes room, refuses on a clear shortfall, or starts measuring. */
  begin(): Promise<void>;
  /** After the build succeeded: hands the bytes it wrote to the build ledger. */
  finish(): Promise<void>;
}

/**
 * The disk headroom of one local native compile. It estimates the bytes the compile writes from the project's recorded
 * builds (or the default for its project type), runs the pressure ladder once when free space on the build's volume is
 * under that estimate plus the critical floor, and refuses on a clear measured shortfall or warns on a smaller one.
 * Request failures alone do not refuse, and cancellation passes through. It measures the build by the drop in free
 * space on that volume between `begin` and `finish`, so it reads two statfs values and walks nothing; writes of other
 * processes in that time count, and a drop that is not positive records nothing.
 */
export function createBuildHeadroom({
  root,
  outputPath = () => root,
  platform,
  context,
}: {
  root: string;
  outputPath?: () => string;
  platform: BuildLedgerPlatform;
  context: StimContext;
}): BuildHeadroom {
  const { env } = context;
  const signal = runCancellationSignal(context) ?? context.signal;
  let started = false;
  let before: number | null = null;
  let short: { estimate: BuildEstimate; requiredMb: number; criticalMb: number } | null = null;
  const projectKey = () => statsProjectKey({ root, commonDir: gitCommonDir(root), repoRoot: repoRoot(root) });
  const space = async (readSignal = signal) => {
    const volume = (await readVolumeSpaceAsync([outputPath()], readSignal))[0] ?? null;
    readSignal.throwIfAborted();
    return volume;
  };

  async function makeRoom(stop: AbortSignal, deadline: number): Promise<void> {
    // @ref LLP 0006#one-bounded-turn-on-the-disk-owner -- Node cannot interrupt synchronous setup reads on a stalled filesystem
    const { thresholds, error } = diskThresholds(loadConfig(), env);
    if (error) return;
    const estimate = estimateBuildBytes({
      records: readBuildLedger(),
      projectKey: projectKey(),
      platform,
      type: buildProjectType(root, platform),
      now: Date.now(),
    });
    const volume = await space(stop);
    const device = volume?.device;
    const { criticalMb } = volumeThresholds(thresholds, volume ?? undefined);
    const requiredMb = (estimate.bytes + criticalMb * MB) / MB;
    if (!volume || device === undefined || volume.freeMb >= requiredMb) return;
    short = { estimate, requiredMb, criticalMb };
    try {
      await runGcThroughStimd(
        {
          headroom: { device, freeMb: requiredMb, protectedRoot: root, deadline },
        },
        context,
        stop,
      );
    } catch {
      stop.throwIfAborted();
    }
  }

  async function bounded<T>(ms: number, work: (stop: AbortSignal) => Promise<T>): Promise<T> {
    const expired = new AbortController();
    const stop = AbortSignal.any([signal, expired.signal]);
    const timer = setTimeout(() => expired.abort(new Error('Build headroom deadline reached.')), ms);
    let abort!: () => void;
    const cancelled = new Promise<never>((_resolve, reject) => {
      abort = () => reject(stop.reason);
      stop.addEventListener('abort', abort, { once: true });
    });
    try {
      return await Promise.race([work(stop), cancelled]);
    } finally {
      clearTimeout(timer);
      stop.removeEventListener('abort', abort);
    }
  }

  return {
    async begin() {
      if (started) return;
      started = true;
      signal.throwIfAborted();
      const begun = performance.now();
      const deadline = Date.now() + HEADROOM_MS;
      let turnEnded = false;
      try {
        await bounded(HEADROOM_MS, (stop) => makeRoom(stop, deadline));
        turnEnded = true;
      } catch (error) {
        if (signal.aborted) throw error;
      }
      if (!turnEnded && !short) return;
      let after: VolumeSpace | null;
      try {
        const left = HEADROOM_MS - (performance.now() - begun);
        after = await bounded(short ? Math.max(left, REMEASURE_MS) : left, space);
      } catch (error) {
        if (signal.aborted) throw error;
        return;
      }
      // @ref LLP 0006#one-bounded-turn-on-the-disk-owner -- after a timeout stimd may still be freeing space, so no baseline
      if (turnEnded) before = after?.freeMb ?? null;
      if (!short || !after || after.freeMb >= short.requiredMb) return;
      const { estimate, criticalMb } = short;
      const estimateMb = estimate.bytes / MB;
      const detail = `this build is expected to write about ${formatSpace(estimateMb)} (${estimate.source === 'history' ? 'the median of recent builds of this project' : 'a default for this project type'}) and only ${formatSpace(after.freeMb)} is free on ${after.volume}`;
      // @ref LLP 0006#a-build-refuses-on-a-clear-shortfall -- only a measured shortfall past the margin refuses
      if (after.freeMb < estimateMb * 0.6) {
        signal.throwIfAborted();
        throw new BuildHeadroomRefusal(`Not enough disk space: ${detail}.`);
      }
      try {
        context.output(
          'stderr',
          `${chalk.yellow(
            phaseLine('disk', `${detail}, with ${formatSpace(criticalMb)} kept as the critical floor; building anyway`),
          )}\n`,
        );
      } catch {}
      signal.throwIfAborted();
    },
    async finish() {
      if (before === null) return;
      try {
        const after = (await space())?.freeMb;
        if (after === undefined) return;
        const bytes = (before - after) * MB;
        if (bytes > 0) setBuildBytes(root, platform, bytes);
      } catch {}
    },
  };
}
