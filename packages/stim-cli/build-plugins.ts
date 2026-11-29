import { cpSync, lstatSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { shippedPluginDigestModule } from './build-plugin-digest.ts';
import { shippedPluginSources } from './src/shipped-plugins.ts';

/**
 * Copies each shipped plugin's files, excluding dot entries and node_modules, to `dist/plugins/<name>`, and writes
 * `dist/shipped-plugins-digest.mjs`, whose bytes are a digest of every copied file, so that the build id of `dist` changes
 * when a shipped plugin does.
 */
export function copyShippedPlugins(packagesDir: string, dist: string): void {
  const plugins = join(dist, 'plugins');
  rmSync(plugins, { recursive: true, force: true });
  mkdirSync(plugins, { recursive: true });
  for (const [plugin, source] of shippedPluginSources(packagesDir))
    cpSync(source, join(plugins, plugin), {
      recursive: true,
      filter: (path) => {
        const name = basename(path);
        if (name.startsWith('.') || name === 'node_modules') return false;
        if (lstatSync(path).isSymbolicLink()) throw new Error(`Shipped plugin entry ${path} is a symbolic link`);
        return true;
      },
    });
  // @ref LLP 0009#run-the-client-build -- the build id covers the shipped plugins through this file
  writeFileSync(join(dist, 'shipped-plugins-digest.mjs'), shippedPluginDigestModule(plugins));
}
