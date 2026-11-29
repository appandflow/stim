import { chmodSync, copyFileSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { shippedPluginDigestModule } from './src/shipped-plugin-digest.ts';
import { shippedPluginSources } from './src/shipped-plugins.ts';

export function copyShippedPlugins(packagesDir: string, dist: string): void {
  const plugins = join(dist, 'plugins');
  rmSync(plugins, { recursive: true, force: true });
  mkdirSync(plugins, { recursive: true });
  for (const [plugin, source] of shippedPluginSources(packagesDir)) {
    const manifest = join(source, 'package.json');
    const { files }: { files?: unknown } = JSON.parse(readFileSync(manifest, 'utf8'));
    if (
      !Array.isArray(files) ||
      !files.every(
        (file: unknown) =>
          typeof file === 'string' &&
          file.split('/').every((part) => /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(part) && part !== 'node_modules'),
      )
    )
      throw new Error(`${manifest} must declare a files array of literal distributable file paths`);

    for (const file of new Set<string>(['package.json', ...files])) {
      const parts = file.split('/');
      let path = source;
      for (const part of parts) {
        if (!lstatSync(path).isDirectory()) throw new Error(`Shipped plugin entry ${path} must be a real directory`);
        path = join(path, part);
      }
      if (!lstatSync(path).isFile()) throw new Error(`Shipped plugin entry ${path} must be a regular file`);
      const dest = join(plugins, plugin, file);
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(path, dest);
      // pnpm pack strips execute bits from ordinary assets; npm pack preserves them.
      chmodSync(dest, 0o644);
    }
  }
  // @ref LLP 0009#run-the-client-build -- the build id covers the shipped plugins through this file
  writeFileSync(join(dist, 'shipped-plugins-digest.mjs'), shippedPluginDigestModule(plugins));
}
