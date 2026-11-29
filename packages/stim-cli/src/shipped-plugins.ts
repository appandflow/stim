import { readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const fromSource = basename(here) === 'src';
const SOURCE_PREFIX = 'plugin-';

// @ref LLP 0023#frozen-and-experimental-plugin-kinds -- a shipped plugin is a manifest directory inside the stim package
export function shippedPluginDir(name: string): string {
  return fromSource ? join(here, '..', '..', `${SOURCE_PREFIX}${name}`) : join(here, 'plugins', name);
}

export function shippedPluginNames(): string[] {
  try {
    const entries = readdirSync(fromSource ? join(here, '..', '..') : join(here, 'plugins'));
    return fromSource
      ? entries.filter((entry) => entry.startsWith(SOURCE_PREFIX)).map((entry) => entry.slice(SOURCE_PREFIX.length))
      : entries;
  } catch {
    return [];
  }
}
