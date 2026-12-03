import { promises as fs } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { throwIfCancelled } from '../cancellation.ts';
import { runCaptured } from '../engine/deps.ts';
import { runCancellationSignal } from '../engine/native-run.ts';
import { HEARTBEAT_INTERVAL_MS } from '../engine/xcode.ts';
import { getExecutor } from '../exec.ts';
import { reidentifyBundle } from '../macos/stage.ts';
import type { ProjectPluginMacosTarget } from '../project-plugin.ts';
import { workspaceDir } from '../workspace/paths.ts';
import { settingValueAt } from '../workspace/settings.ts';
import type { MacosArtifactRecipe, MacosProject } from './macos-project.ts';

const FILE_NAME = /^(?!\.\.?$)[^/\0]+$/;

function failure(message: string, remedy: string): Error {
  return Object.assign(new Error(message), { code: 'STIM_BUILD_FAILED', remedy });
}

async function isFile(path: string): Promise<boolean> {
  return (await fs.stat(path).catch(() => null))?.isFile() ?? false;
}

// @ref LLP 0014#use-fixed-invocations -- the manifest's program and argument list run as written, with no shell
export function pluginMacosProject(
  root: string,
  plugin: { id: string; name: string; package: string; dir: string },
  { build }: ProjectPluginMacosTarget,
): MacosProject {
  const local = `the plugin ${plugin.package} builds this ${plugin.name} project with its own command, on this machine and with no cache`;
  return {
    async prepare(context, settings) {
      const configured = settingValueAt(settings, 'macos.arguments');
      const manifest = `the macOS build command in the package.json of the plugin ${plugin.package}`;
      const recipe: MacosArtifactRecipe = {
        product: plugin.id,
        arguments: Array.isArray(configured) ? configured.filter((arg) => typeof arg === 'string') : [],
        bundleId: '',
        offload: { unsupported: local },
        async compile({ writer, note }) {
          const signal = runCancellationSignal(context) ?? context.signal;
          const [executable, ...declared] = build.debug;
          const install = `Install ${executable}${isAbsolute(executable) ? '' : ' and put it on PATH'}, or correct ${manifest}.`;
          // @ref LLP 0014#use-fixed-invocations -- a bare name resolves on PATH from the plugin's directory, never from the project root
          const program = getExecutor().findExecutable(executable, { cwd: plugin.dir, env: context.env });
          if (!program)
            throw failure(
              `The plugin ${plugin.package} could not start ${executable}: it is not ${isAbsolute(executable) ? 'an executable file' : 'on PATH'}.`,
              install,
            );
          const folder = join(workspaceDir(root), 'plugin-build', 'macos-debug');
          await fs.rm(folder, { recursive: true, force: true });
          await fs.mkdir(folder, { recursive: true });
          const output = join(folder, `${plugin.id}.app`);
          const run = await runCaptured({
            cmd: program,
            args: declared.map((arg) => (arg === '{root}' ? root : arg === '{output}' ? output : arg)),
            cwd: root,
            env: context.env,
            spawn: (file, args, options) => getExecutor().spawn(file, args, options),
            managedContext: context,
            now: Date.now,
            heartbeatMs: HEARTBEAT_INTERVAL_MS,
            onHeartbeat: note,
            logWriter: writer,
            event: 'plugin_build',
            label: 'build',
          });
          throwIfCancelled(signal, 'macOS build');
          if (run.error)
            throw failure(
              `The plugin ${plugin.package} could not start ${executable}: ${run.error instanceof Error ? run.error.message : String(run.error)}`,
              install,
            );
          if (run.code !== 0)
            throw failure(
              `The macOS build command of the plugin ${plugin.package} (${executable}) ${run.code === null ? `was stopped by ${run.signal ?? 'a signal'}` : `exited with code ${run.code}`}.`,
              `Read the build output with stim logs --source build, fix the ${plugin.name} project or ${manifest}, then retry.`,
            );
          const wrote = `Check that ${manifest} writes one .app bundle to the {output} argument.`;
          if (!(await fs.stat(output).catch(() => null))?.isDirectory())
            throw failure(
              `The macOS build command of the plugin ${plugin.package} (${executable}) exited with code 0 and wrote no app bundle at ${output}.`,
              wrote,
            );
          let plist: { CFBundleExecutable?: unknown; CFBundleIdentifier?: unknown };
          try {
            plist = JSON.parse(
              await getExecutor().runFileAsync(
                'plutil',
                ['-convert', 'json', '-o', '-', join(output, 'Contents', 'Info.plist')],
                { timeoutMs: 10_000, declareFor: context },
              ),
            );
          } catch (error) {
            throwIfCancelled(signal, 'macOS build');
            throw failure(
              `The app the plugin ${plugin.package} built has no readable Contents/Info.plist: ${error instanceof Error ? error.message : String(error)}`,
              wrote,
            );
          }
          const { CFBundleExecutable: product, CFBundleIdentifier: bundleId } = plist;
          if (
            typeof product !== 'string' ||
            !FILE_NAME.test(product) ||
            typeof bundleId !== 'string' ||
            bundleId === '' ||
            !(await isFile(join(output, 'Contents', 'MacOS', product)))
          )
            throw failure(
              `The app the plugin ${plugin.package} built must name a CFBundleIdentifier and a CFBundleExecutable that is a file in Contents/MacOS.`,
              wrote,
            );
          recipe.product = product;
          recipe.bundleId = bundleId;
          return output;
        },
        async stage(bin, bundle, bundleId, displayName) {
          await fs.rm(bundle, { recursive: true, force: true });
          await fs.rename(bin, bundle);
          await reidentifyBundle(context, bundle, bundleId, displayName);
        },
        validateFetched: async () => {
          throw new Error(local);
        },
      };
      return recipe;
    },
  };
}
