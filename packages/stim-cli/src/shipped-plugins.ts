import { createHash } from 'node:crypto';
import { cpSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isJsonObject, SHIPPED_PLUGIN_PACKAGE_PREFIX, shippedPluginName } from '@stim-cli/core/state';

const here = dirname(fileURLToPath(import.meta.url));
const fromSource = basename(here) === 'src';
const SOURCE_FOLDER_PREFIX = 'plugin-';

/**
 * The plugins in a workspace `packages` folder that ship inside the stim package, keyed by the short name their
 * package name gives: a `plugin-<name>` folder whose package.json is named `@stim-cli/plugin-<name>`. Throws for a
 * folder whose package name does not give its folder's name.
 */
export function shippedPluginSources(packagesDir: string): Map<string, string> {
  const sources = new Map<string, string>();
  for (const folder of readdirSync(packagesDir).filter((entry) => entry.startsWith(SOURCE_FOLDER_PREFIX))) {
    const dir = join(packagesDir, folder);
    const manifest: unknown = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    const name = isJsonObject(manifest) ? manifest.name : undefined;
    const short =
      typeof name === 'string' && name.startsWith(SHIPPED_PLUGIN_PACKAGE_PREFIX) ? shippedPluginName(name) : null;
    if (short === null || `${SOURCE_FOLDER_PREFIX}${short}` !== folder)
      throw new Error(
        `${join(dir, 'package.json')} is named ${JSON.stringify(name)}; a plugin shipped with Stim sits in plugin-<name> and is named ${SHIPPED_PLUGIN_PACKAGE_PREFIX}<name>`,
      );
    sources.set(short, dir);
  }
  return sources;
}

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

let sources: Map<string, string> | null = null;

function sourceDirs(): Map<string, string> {
  sources ??= shippedPluginSources(join(here, '..', '..'));
  return sources;
}

// @ref LLP 0023#frozen-and-experimental-plugin-kinds -- a shipped plugin is a manifest directory inside the stim package
export function shippedPluginDir(name: string): string | null {
  return fromSource ? (sourceDirs().get(name) ?? null) : join(here, 'plugins', name);
}

export function shippedPluginNames(): string[] {
  if (fromSource) return [...sourceDirs().keys()];
  try {
    return readdirSync(join(here, 'plugins'));
  } catch {
    return [];
  }
}
