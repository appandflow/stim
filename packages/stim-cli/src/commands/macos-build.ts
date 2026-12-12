import type { StimContext } from '@stim-cli/core';
import type { PlatformBuildOptions } from '@stim-cli/core/protocol';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { MacosBuild } from '@stim-cli/core/state';
import { phaseLine } from '../command-output.ts';
import { workspaceShareURL } from '../devices/stim-desktop.ts';
import { errorRemedy } from '../engine/build-ledger.ts';
import { pruneArtifactCopies } from '../engine/recorded-build.ts';
import { recordFinishedBuild, startBuildProgress, tapBuildLog } from '../engine/build-progress.ts';
import { runCancellationSignal, withNativeBuildRun } from '../engine/native-run.ts';
import { cancelledError, throwIfCancelled } from '../cancellation.ts';
import { macosConfigurationLabel, resolveMacosConfiguration } from '../integrations/macos-project.ts';
import { projectRegistry } from '../integrations/projects.ts';
import { buildMacosBundle } from '../macos/build.ts';
import { macosDir } from '../macos/state.ts';
import { createNdjsonWriter } from '../ndjson.ts';
import { resolveBuildPlacement } from '../build-placement.ts';
import { ensureWorkspaceStorageAsync, workspaceDir, workspaceLogsDir } from '../workspace/paths.ts';
import { resolveProjectSettingsAsync, settingShapeErrors, SETTING_SHAPE_REMEDY } from '../workspace/settings.ts';
import { getProject, upsertProject, withConfigLockAsync } from '../workspace/config.ts';
import { recordWorkspaceUseAsync } from '../workspace/workspace-state.ts';

export type MacosBuildOptions = Omit<Extract<PlatformBuildOptions, { platform: 'macos' }>, 'platform'>;

export interface MacosBuildFacts {
  product: string;
  /** Owned copy, retained with this workspace until the next macOS build or worktree removal. */
  bundle: string;
  bundleId: string;
  executable: string;
  build: MacosBuild;
  logs: { dir: string };
  links: { workspace: string };
}

export async function buildMacosOperation(
  context: StimContext,
  root: string,
  options: MacosBuildOptions,
): Promise<MacosBuildFacts> {
  const note = (line: string) => context.output('stderr', `${line}\n`);
  if (process.platform !== 'darwin') throw new Error('Building a macOS app requires a Mac with Swift installed.');
  root = realpathSync(root);
  const selected = projectRegistry.selectMacos(root);
  if ('problem' in selected)
    throw Object.assign(new Error(selected.problem.message), {
      code: 'STIM_NO_PROJECT',
      remedy: selected.problem.remedy,
    });
  const { settings } = await resolveProjectSettingsAsync(root, {
    env: context.env,
    signal: runCancellationSignal(context) ?? context.signal,
  });
  const [shape] = settingShapeErrors(settings);
  if (shape) throw Object.assign(new Error(`${shape} ${SETTING_SHAPE_REMEDY}`), { code: 'STIM_BAD_ARG' });
  const configuration = resolveMacosConfiguration(options.configuration);
  const placement = resolveBuildPlacement(options.remoteBuild);
  if (placement.failure) throw Object.assign(new Error(placement.failure.message), placement.failure);
  const recipe = await (await selected.load()).prepare(context, settings, { configuration });
  await ensureWorkspaceStorageAsync(root, context.signal);
  return withNativeBuildRun(
    context,
    root,
    { command: 'build', platform: 'macos' },
    async (claim) => {
      await withConfigLockAsync(() => {
        if (!getProject(root)) upsertProject(root, {});
      });
      await recordWorkspaceUseAsync(root, new Date(), context.env, context.cwd, context.signal);
      const started = Date.now();
      const progress = startBuildProgress({ root, platform: 'macos', slot: 'default', claim, note });
      const logs = workspaceLogsDir(root);
      const writer = tapBuildLog(
        createNdjsonWriter(join(logs, 'build-artifact-macos.ndjson'), { truncate: true }),
        progress,
      );
      const build: MacosBuild = {
        state: 'running',
        startedAt: new Date(started).toISOString(),
        buildMachine: placement.selected,
      };
      let directory: string | undefined;
      let succeeded = false;
      let remedy: string | undefined;
      try {
        const artifacts = join(workspaceDir(root), 'artifacts');
        mkdirSync(artifacts, { recursive: true });
        directory = mkdtempSync(join(artifacts, 'macos-'));
        const bundle = join(directory, `${recipe.product}.app`);
        await buildMacosBundle({
          context,
          root,
          recipe,
          bundle,
          identify: ({ bundleId }) => ({ bundleId }),
          scratch: join(macosDir(root), 'build'),
          writer,
          note,
          progress,
          record: build,
          buildMachine: placement.selected,
        });
        throwIfCancelled(runCancellationSignal(context), 'macOS build');
        const executable = realpathSync(join(bundle, 'Contents', 'MacOS', recipe.product));
        const links = {
          workspace: await workspaceShareURL(
            root,
            { platform: 'macos' },
            runCancellationSignal(context) ?? context.signal,
          ),
        };
        throwIfCancelled(runCancellationSignal(context), 'macOS build');
        build.state = 'ok';
        succeeded = true;
        return {
          product: recipe.product,
          bundle,
          bundleId: recipe.bundleId,
          executable,
          build,
          logs: { dir: logs },
          links,
        };
      } catch (error) {
        const failure = runCancellationSignal(context)?.aborted ? cancelledError('macOS build', error) : error;
        build.state = 'failed';
        build.error = failure instanceof Error ? failure.message : String(failure);
        build.errorCode = (failure as { code?: string }).code;
        remedy = errorRemedy(failure);
        throw failure;
      } finally {
        build.finishedAt = new Date().toISOString();
        build.durationMs = Date.now() - started;
        try {
          recordFinishedBuild(
            root,
            {
              platform: 'macos',
              status: build.state,
              configuration: macosConfigurationLabel(configuration),
              fingerprint: build.fingerprint ?? null,
              cacheKey: build.cacheKey ?? null,
              cacheHit: build.cacheHit ? (build.cacheSource === 'provider' ? 'remote' : 'local') : false,
              cacheSkipped: !build.cacheKey,
              durationMs: build.durationMs,
              startedAt: build.startedAt,
              errorCode: build.errorCode,
              buildMachine: build.buildMachine,
              builtOn: build.builtOn,
              offloadedTo: build.offloadedTo,
              offloadFallback: build.offloadFallback,
              offloadReason: build.offloadReason,
              compileSteps: progress.steps(),
              ...(build.error ? { ledger: { message: build.error, remedy } } : {}),
            },
            { artifactOnly: true },
          );
        } catch (error) {
          note(phaseLine('state', `could not record the build: ${(error as Error)?.message || error}`));
        } finally {
          if (!succeeded && directory) rmSync(directory, { recursive: true, force: true });
          if (succeeded && directory)
            await pruneArtifactCopies(root, 'macos', directory, (line) => note(phaseLine('artifacts', line)));
          writer.close();
          progress.clear();
        }
      }
    },
    { write: note },
  );
}
