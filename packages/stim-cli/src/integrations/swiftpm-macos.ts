import { existsSync, realpathSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { spawnDeclared } from '../engine/spawn-claims.ts';
import { getExecutor } from '../exec.ts';
import { swiftpmArtifactCache } from '../macos/artifact-cache.ts';
import { resolveBundleExtras, setBundleName, stageBundle, validateInfoPlist } from '../macos/stage.ts';
import { logLines, type NdjsonWriter } from '../ndjson.ts';
import { macosToolchainAsync } from '../engine/toolchain.ts';
import { resolveOptimizations } from '../optimizations.ts';
import { repoRootAsync } from '../workspace/worktree.ts';
import type { MacosArtifactRecipe, MacosProject } from './macos-project.ts';
import { configDir, type StimContext } from '@stim-cli/core';
import { compileSwiftpm, swiftpmSupportsCompilationCache } from './swiftpm-compilation-cache.ts';

export function swiftpmMacosProject(root: string): MacosProject {
  return {
    async prepare(context, settings) {
      const macos = settings.macos as
        | { product?: string; infoPlist?: string; arguments?: string[]; resources?: unknown; assetCatalog?: unknown }
        | undefined;
      if (!macos?.product || !macos.infoPlist) {
        throw Object.assign(
          new Error('Set macos.product and macos.infoPlist explicitly in .stim.json. See stim guide macos.'),
          { code: 'STIM_BAD_ARG' },
        );
      }
      const { product, infoPlist } = macos;
      const { bundleId } = await validateInfoPlist(context, root, product, infoPlist);
      const repository = realpathSync(
        (await repoRootAsync(root, { env: context.env, signal: context.signal })) ?? root,
      );
      const extras = resolveBundleExtras(root, repository, macos.resources, macos.assetCatalog);
      const optimizations = resolveOptimizations(settings, context.env).ios;
      const recipe: MacosArtifactRecipe = {
        outputPath: configDir(),
        product,
        arguments: macos.arguments ?? [],
        bundleId,
        async compile({ scratch, writer, note }) {
          const args = ['build', '-c', 'debug', '--product', product, '--scratch-path', scratch, '--jobs', '2'];
          await compileSwiftpm({
            context,
            root,
            note,
            optimizations,
            build: (cacheArgs, onLine) => tool(context, root, [...args, ...cacheArgs], writer, note, false, onLine),
          });
          return tool(
            context,
            root,
            ['build', '-c', 'debug', '--scratch-path', scratch, '--show-bin-path'],
            writer,
            () => {},
            true,
          );
        },
        stage: (bin, bundle, id, displayName) =>
          stageBundle(context, root, product, infoPlist, bin, bundle, id, extras, displayName),
        async validateFetched(bundle, id, displayName) {
          const executable = join(bundle, 'Contents', 'MacOS', product);
          const plist = JSON.parse(
            await getExecutor().runFileAsync(
              'plutil',
              ['-convert', 'json', '-o', '-', join(bundle, 'Contents', 'Info.plist')],
              {
                timeoutMs: 10_000,
                declareFor: context,
              },
            ),
          );
          if (plist.CFBundleIdentifier !== id || plist.CFBundleExecutable !== product || !existsSync(executable))
            throw new Error('The fetched macOS bundle does not match the requested identity and executable.');
          for (const destination of [
            ...Object.keys(extras.resources),
            ...(extras.assetCatalog ? ['Assets.car'] : []),
          ]) {
            if (!existsSync(join(bundle, 'Contents', 'Resources', destination)))
              throw new Error(`The fetched macOS bundle lacks declared resource ${destination}.`);
          }
          if (displayName !== undefined) {
            await setBundleName(context, join(bundle, 'Contents', 'Info.plist'), displayName);
            await getExecutor().runFileAsync('codesign', ['--force', '--sign', '-', bundle], {
              timeoutMs: 'unbounded',
              declareFor: context,
            });
          }
          await getExecutor().runFileAsync('codesign', ['--verify', '--strict', bundle], {
            timeoutMs: 'unbounded',
            declareFor: context,
          });
        },
        offload: {
          target: async (runsOnWorker) => ({
            platform: 'macos',
            local: await macosToolchainAsync(),
            ...(runsOnWorker ? { runsOnWorker: true as const } : {}),
          }),
          request: (id) => ({
            platform: 'macos',
            product,
            optimizations,
            infoPlist: relative(root, resolve(root, infoPlist)),
            bundleId: id,
            resources: Object.fromEntries(
              Object.entries(extras.resources).map(([destination, source]) => [
                destination,
                relative(repository, source),
              ]),
            ),
            assetCatalog: extras.assetCatalog ? relative(repository, extras.assetCatalog) : null,
          }),
        },
      };
      const unmappedPeerBlocked =
        (!optimizations.prefixMapping ||
          optimizations.compilationCache === false ||
          optimizations.swiftCompilationCache === false) &&
        (await swiftpmSupportsCompilationCache(context, root, true, context.signal));
      recipe.cache = swiftpmArtifactCache(
        context,
        root,
        settings,
        recipe,
        {
          product,
          infoPlist,
          resources: Object.fromEntries(
            Object.entries(extras.resources).map(([destination, source]) => [destination, relative(root, source)]),
          ),
          assetCatalog: extras.assetCatalog ? relative(root, extras.assetCatalog) : null,
        },
        { unmappedPeerBlocked },
      );
      return recipe;
    },
  };
}

async function tool(
  context: StimContext,
  root: string,
  args: string[],
  writer: NdjsonWriter,
  note: (line: string) => void,
  capture = false,
  onLine?: (line: string) => void,
): Promise<string> {
  const child = spawnDeclared(context, () =>
    getExecutor().spawn('swift', args, { cwd: root, detached: true, stdio: ['ignore', 'pipe', 'pipe'] }),
  );
  let stdout = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    if (capture) stdout += chunk.toString('utf8');
  });
  const write = (msg: string) => {
    writer.write({ src: 'build', platform: 'macos', level: 'debug', msg });
    onLine?.(msg);
    note(msg);
  };
  if (child.stdout) logLines(child.stdout, write);
  if (child.stderr) logLines(child.stderr, write);
  await new Promise<void>((done, reject) => {
    child.once('error', reject);
    child.once('close', (code) =>
      code === 0 ? done() : reject(new Error(`swift ${args[0]} failed (${code}). See stim logs --source build.`)),
    );
  });
  return stdout.trim();
}
