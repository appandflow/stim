import type { BuildRefusalReason } from '@stim-cli/core/protocol';
import type { StimContext } from '@stim-cli/core';
import { withDrainingCancellation } from '../engine/operation-state.ts';
import { runCancellationSignal } from '../engine/native-run.ts';
import { throwIfCancelled } from '../cancellation.ts';
import { setRemoteLogSink } from '../remote-log.ts';
import { buildPlacementRecord, type PlacementCandidate } from '../placement-log.ts';
import { existsSync, promises as fs, renameSync } from 'node:fs';
import { join } from 'node:path';
import { machineCapacity, type MacosBuild } from '@stim-cli/core/state';
import { acquireBuildSlot, releaseBuildSlot } from '../engine/build-slots.ts';
import { NO_BUILD_PROGRESS, type BuildProgress } from '../engine/build-progress.ts';
import type { MacosAppIdentity, MacosArtifactRecipe } from '../integrations/macos-project.ts';
import type { NdjsonWriter } from '../ndjson.ts';
import {
  chooseBuildMachine,
  closeOffload,
  offloadBuild,
  buildPlacementCandidates,
  offloadPlacement,
  placementDetail,
  remotePhaseText,
  type BuildHandoff,
  type OffloadChoice,
} from '../offload/client.ts';
import {
  busyBuildMachineRemedy,
  workerBuildFailedRemedy,
  automaticBuild,
  namedBuildMachine,
  OffloadRefusal,
  requireLocalBuild,
} from '../build-placement.ts';
import { markBuildEnded } from '../build-end-marker.ts';
import { createBuildHeadroom } from '../engine/build-headroom-run.ts';
import { macosDir } from './state.ts';
import { reidentifyBundle } from './stage.ts';
import { validateMacosArtifactPlatform } from './artifact-platform.ts';
import { COMPILATION_CACHE_CORRUPT } from '../cache/compilation-cache-corruption.ts';

export async function buildMacosBundle({
  context,
  root,
  recipe,
  bundle,
  identify,
  scratch,
  writer,
  note,
  record,
  buildMachine,
  hostServerKey,
  progress = NO_BUILD_PROGRESS,
}: {
  context: StimContext;
  root: string;
  recipe: MacosArtifactRecipe;
  bundle: string;
  identify: MacosAppIdentity;
  scratch: string;
  writer: NdjsonWriter;
  note: (line: string) => void;
  record?: MacosBuild;
  buildMachine: string;
  hostServerKey?: string;
  progress?: BuildProgress;
}): Promise<{
  bundleId: string;
  displayName?: string;
  offloadedTo: string | null;
  offloadFallback: string | null;
  handoff: BuildHandoff | null;
}> {
  const signal = runCancellationSignal(context) ?? context.signal;
  return withDrainingCancellation(context, signal, async () => {
    throwIfCancelled(signal, 'macOS build');
    let { bundleId, displayName } = identify(recipe);
    const { machines, localEnabled } = buildPlacementCandidates(buildMachine);
    const builder = namedBuildMachine(buildMachine) ? machines[0] : undefined;
    const runsOnWorker = hostServerKey !== undefined && builder?.serverKey === hostServerKey;
    if (record) record.buildMachine = buildMachine;
    setRemoteLogSink(context, (entry) => writer.write({ ...entry, platform: 'macos' }));
    const write = (msg: string) => {
      writer.write({ src: 'build', platform: 'macos', level: 'info', msg });
      note(msg);
    };
    let offloadFallback: string | null = null;
    let asked: PlacementCandidate[] = [];
    let failedMachine: string | undefined;
    let refusalReason: BuildRefusalReason | undefined;
    let workerReason: string | undefined;
    const fallBack = (reason: string) => {
      writer.write(
        buildPlacementRecord({
          platform: 'macos',
          buildMachine,
          candidates: asked,
          event: 'placement_fallback',
          fallback: {
            code: failedMachine ? 'offload-failed' : 'no-remote-mac-took-it',
            reason,
            machine: failedMachine,
          },
        }),
      );
      const failed = failedMachine && workerReason ? workerBuildFailedRemedy(failedMachine, workerReason) : undefined;
      if (namedBuildMachine(buildMachine))
        throw new OffloadRefusal(
          buildMachine,
          reason,
          failed ?? busyBuildMachineRemedy(buildMachine, failedMachine ? [] : asked, refusalReason),
        );
      requireLocalBuild(buildMachine, reason, failed);
      offloadFallback = reason;
      if (record) record.offloadFallback = reason;
      writer.write({ src: 'build', platform: 'macos', level: 'warn', event: 'offload_failed', msg: reason });
      write(`${reason} -> building here`);
      write(`placement: here (${reason})`);
    };
    await fs.mkdir(macosDir(root), { recursive: true });
    const staging = await fs.mkdtemp(join(macosDir(root), 'staging-'));
    const promote = (path: string) => {
      const backup = join(staging, 'previous.app');
      const previous = existsSync(bundle);
      if (previous) renameSync(bundle, backup);
      try {
        renameSync(path, bundle);
      } catch (error) {
        if (previous) renameSync(backup, bundle);
        throw error;
      }
    };
    let choice: OffloadChoice | null = null;
    let retainStaging = false;
    let identity: { hash: string; key: string } | null = null;
    const save = async (path: string, prefixMapped?: boolean) => {
      if (!recipe.cache || !identity) return;
      try {
        if ((await recipe.cache.identity()).hash !== identity.hash) {
          if (record) {
            delete record.fingerprint;
            delete record.cacheKey;
          }
          write('macOS inputs changed during the build; installing without caching.');
          return;
        }
        const directory = join(staging, 'cache-store');
        await fs.mkdir(directory);
        await recipe.cache.store(identity.key, path, directory, prefixMapped);
      } catch (error) {
        if (error instanceof Error && 'reportCleanup' in error) {
          retainStaging = true;
          throw error;
        }
        throwIfCancelled(signal, 'macOS cache store');
        write(`macOS cache store skipped: ${error instanceof Error ? error.message : String(error)}`);
      }
    };
    try {
      if (record) record.cacheHit = false;
      if (recipe.cache && !runsOnWorker) {
        try {
          identity = await recipe.cache.identity();
          if (record) {
            record.fingerprint = identity.hash;
            record.cacheKey = identity.key;
          }
          const hit = await recipe.cache.restore(identity.key, join(staging, 'cache-read'));
          if (hit && (await recipe.cache.identity()).hash === identity.hash) {
            await reidentifyBundle(context, hit.bundle, bundleId, displayName);
            await recipe.validateFetched(hit.bundle, bundleId, displayName);
            throwIfCancelled(signal, 'macOS cache restore');
            promote(hit.bundle);
            if (record) {
              record.cacheHit = true;
              record.cacheSource = hit.tier;
            }
            write(`macOS cache hit (${hit.tier})`);
            return { bundleId, displayName, offloadedTo: null, offloadFallback: null, handoff: null };
          }
        } catch (error) {
          if (error instanceof Error && 'reportCleanup' in error) {
            retainStaging = true;
            throw error;
          }
          throwIfCancelled(signal, 'macOS cache lookup');
          write(`macOS cache lookup skipped: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      let cacheOnly = false;
      const { offload } = recipe;
      if ('unsupported' in offload) {
        const placement = offloadPlacement({
          localEnabled,
          machines: machines.length,
          here: machineCapacity(),
          unsupported: offload.unsupported,
          selected: buildMachine,
        });
        writer.write(
          buildPlacementRecord({
            platform: 'macos',
            buildMachine,
            stays: { code: placement.code, reason: placement.reason },
          }),
        );
        write(`placement: here (${placement.reason})`);
      } else {
        try {
          const peer = recipe.cache?.peer?.() ?? null;
          const request = {
            ...offload.request(bundleId),
            ...(peer ? { artifactInputs: peer.inputs, cacheArtifact: peer.write } : {}),
          };
          const here = machineCapacity();
          const placement = offloadPlacement({
            localEnabled,
            machines: machines.length,
            here,
            unsupported: null,
            selected: buildMachine,
          });
          cacheOnly = !placement.offload && placement.code === 'this-mac-free' && peer !== null;
          if (placement.offload || cacheOnly) {
            const chosen = await chooseBuildMachine({
              projectRoot: root,
              target: await offload.target(runsOnWorker),
              here,
              machines,
              selected: buildMachine,
              note: (line) => write(`offload: ${line}`),
              onCandidates: (each) => (asked = each),
              cacheOnly,
              ...(peer ? { swiftpmArtifact: request } : {}),
            });
            if (typeof chosen === 'string') throw new Error(chosen);
            choice = chosen;
            failedMachine = chosen.machine;
            const chosenReason = `${placement.reason}${placementDetail(chosen)}`;
            writer.write(
              buildPlacementRecord({
                platform: 'macos',
                buildMachine,
                candidates: asked,
                chose: { machine: chosen.machine, reason: chosenReason },
              }),
            );
            write(`placement: ${choice.machine} (${chosenReason})`);
            const outcome = await offloadBuild({
              choice,
              request,
              stagingDir: join(staging, 'offload'),
              onPhase: (phase, line) => note(remotePhaseText(phase, line, choice!.machine)),
              onEnter: (phase) => {
                if (record && ['compile', 'build', 'prebuild', 'pods'].includes(phase))
                  record.builtOn = choice!.machine;
                progress.place({ host: choice!.machine, phase });
                progress.step(phase === 'fetch' ? 'install' : 'compile');
              },
              onRecord: (entry) => writer.write({ ...entry, offloadedTo: choice!.machine }),
              note: write,
            });
            progress.place(null);
            if (!outcome.ok) {
              if (outcome.compilationCacheCorrupt !== undefined && (namedBuildMachine(buildMachine) || !localEnabled)) {
                throw Object.assign(new Error(`${choice.machine}: ${outcome.compilationCacheCorrupt}`), {
                  code: COMPILATION_CACHE_CORRUPT,
                  remedy: `Run the same command again. If the message says Stim did not empty the cache on ${choice.machine}, rerun with --remote-build local to build here.`,
                });
              }
              refusalReason = outcome.refusalReason;
              failedMachine = outcome.machine ?? failedMachine;
              workerReason = outcome.reason;
              throw new Error(`${outcome.machine}: ${outcome.reason}`);
            }
            progress.step('install');
            if (outcome.cacheHit) {
              await reidentifyBundle(context, outcome.artifactPath, bundleId, displayName);
              await validateMacosArtifactPlatform(
                context,
                outcome.artifactPath,
                recipe.product,
                signal,
                runsOnWorker ? chosen.offer.toolchain.arch : undefined,
              );
            }
            await recipe.validateFetched(outcome.artifactPath, bundleId, displayName);
            throwIfCancelled(signal, 'macOS build');
            promote(outcome.artifactPath);
            if (record) {
              delete record.fingerprint;
              delete record.cacheKey;
              record.offloadedTo = outcome.machine;
              record.offloadReason = `${placement.reason}${placementDetail(chosen)}`;
              record.builtOn = outcome.machine;
              record.cacheHit = outcome.cacheHit === true;
              if (outcome.cacheHit) record.cacheSource = 'peer';
            }
            return {
              bundleId,
              displayName,
              offloadedTo: outcome.machine,
              offloadFallback: null,
              handoff: outcome.handoff ?? null,
            };
          }
          writer.write(
            buildPlacementRecord({
              platform: 'macos',
              buildMachine,
              stays: { code: placement.code, reason: placement.reason },
            }),
          );
          write(`placement: here (${placement.reason})`);
        } catch (error) {
          if (error instanceof Error && 'reportCleanup' in error) {
            retainStaging = true;
            throw error;
          }
          throwIfCancelled(signal, 'macOS build');
          if (error instanceof Error && 'code' in error && error.code === COMPILATION_CACHE_CORRUPT) throw error;
          if (cacheOnly) write(`placement: here (no reusable peer artifact)`);
          else fallBack(error instanceof Error ? error.message : String(error));
        } finally {
          if (choice) closeOffload(choice);
        }
      }
      let slot: Awaited<ReturnType<typeof acquireBuildSlot>> | undefined;
      try {
        slot = await acquireBuildSlot({
          signal,
          automatic: automaticBuild(buildMachine),
          root,
          logFile: writer.file,
          out: note,
          waitingFor: (info) => progress.waitingFor(info, 'build-slot'),
        });
        requireLocalBuild(buildMachine);
        const headroom = createBuildHeadroom({
          root,
          outputPath: recipe.outputPath,
          platform: 'macos',
          context,
        });
        await headroom.begin();
        if (record) record.builtOn = 'here';
        progress.step('compile');
        let compiled: Awaited<ReturnType<typeof recipe.compile>>;
        try {
          compiled = await recipe.compile({ scratch, writer, note });
          await headroom.finish();
        } finally {
          markBuildEnded(root);
        }
        progress.step('install');
        ({ bundleId, displayName } = identify(recipe));
        const staged = join(staging, `${recipe.product}.app`);
        await recipe.stage(compiled.bin, staged, bundleId, displayName);
        throwIfCancelled(signal, 'macOS build');
        releaseBuildSlot(slot);
        slot = undefined;
        await save(staged, compiled.prefixMapped);
        promote(staged);
        return { bundleId, displayName, offloadedTo: null, offloadFallback, handoff: null };
      } finally {
        releaseBuildSlot(slot);
      }
    } finally {
      try {
        if (!retainStaging) await fs.rm(staging, { recursive: true, force: true });
      } catch {}
    }
  });
}
