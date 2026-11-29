import { readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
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
