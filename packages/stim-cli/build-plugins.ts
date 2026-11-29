import { createHash } from 'node:crypto';
import { cpSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { shippedPluginSources } from './src/shipped-plugins.ts';

/**
 * Copies each shipped plugin's files, without node_modules, to `dist/plugins/<name>`, and writes
 * `dist/shipped-plugins-digest.mjs`, whose bytes are a digest of every copied file, so that the build id of `dist` changes
 * when a shipped plugin does.
 */
export function copyShippedPlugins(packagesDir: string, dist: string): void {
  const plugins = join(dist, 'plugins');
  rmSync(plugins, { recursive: true, force: true });
  for (const [name, source] of shippedPluginSources(packagesDir))
    cpSync(source, join(plugins, name), {
      recursive: true,
      filter: (path) => !relative(source, path).split(sep).includes('node_modules'),
    });
  const digest = createHash('sha256');
  for (const file of readdirSync(plugins, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(plugins, join(entry.parentPath, entry.name)).split(sep).join('/'))
    .toSorted()) {
    digest.update(`${file}\0`);
    digest.update(readFileSync(join(plugins, file)));
  }
  // @ref LLP 0023#frozen-and-experimental-plugin-kinds -- the build id covers the shipped plugins through this file
  writeFileSync(join(dist, 'shipped-plugins-digest.mjs'), `export default '${digest.digest('hex')}';\n`);
}
