import { readFileSync, rmSync } from 'node:fs';
import { build } from 'tsdown';

/**
 * Builds the project plugin in the working directory: the module its manifest names, `dist/<name>.mjs`, from
 * `src/<name>.ts`, with each source module it imports as its own file beside it. A manifest that names no module
 * builds nothing.
 */
const { stimPlugin } = JSON.parse(readFileSync('package.json', 'utf8'));
const module = stimPlugin?.project?.module;
rmSync('dist', { recursive: true, force: true });
if (module !== undefined) {
  const name = /^dist\/([a-z0-9-]+)\.mjs$/.exec(module)?.[1];
  if (!name) throw new Error(`stimPlugin.project.module is ${JSON.stringify(module)}, not dist/<name>.mjs`);
  await build({
    config: false,
    entry: [`src/${name}.ts`],
    unbundle: true,
    format: 'esm',
    dts: false,
    outDir: 'dist',
    target: 'node22.12',
    platform: 'node',
    tsconfig: 'tsconfig.json',
    fixedExtension: true,
    logLevel: 'warn',
  });
}
