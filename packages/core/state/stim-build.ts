import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

const BUILD_ID = /^[0-9a-f]{12}$/;

/**
 * A digest of Stim's built code: the first 16 hex characters of the sha256 over the sorted `*.mjs` names and
 * bytes of a `stim` `dist` directory. A remote machine that reports no build compatibility version offloads only
 * with the same one. With `suffix` `.cjs` over `dist/injected`, it names the files Stim injects into a project's
 * Metro.
 */
export function stimBuildDigest(dir: string, suffix = '.mjs'): string | null {
  try {
    const hash = createHash('sha256');
    const names = readdirSync(dir)
      .filter((entry) => entry.endsWith(suffix))
      .toSorted();
    if (names.length === 0) return null;
    for (const name of names) {
      hash.update(name);
      hash.update(readFileSync(join(dir, name)));
    }
    return hash.digest('hex').slice(0, 16);
  } catch {
    return null;
  }
}

/**
 * A build's id: the 12-hex build recorded in its engine-store manifest when sealed directly under `engineRoot`
 * (defaulting to `STIM_ENGINE_ROOT` or `~/.stim/engine`), else the first 12 hex characters of its digest.
 */
export function stimBuildId(
  dir: string,
  engineRoot: string = process.env.STIM_ENGINE_ROOT || join(homedir(), '.stim', 'engine'),
): string | null {
  try {
    if (!statSync(dir).isDirectory()) return null;
  } catch {
    return null;
  }
  try {
    const tree = dirname(realpathSync.native(dir));
    const manifest: unknown = JSON.parse(readFileSync(join(tree, '.stim-manifest.json'), 'utf8'));
    if (
      typeof manifest === 'object' &&
      manifest !== null &&
      'build' in manifest &&
      typeof manifest.build === 'string' &&
      BUILD_ID.test(manifest.build) &&
      basename(tree) === manifest.build &&
      dirname(tree) === realpathSync.native(engineRoot)
    ) {
      return manifest.build;
    }
  } catch {}
  return stimBuildDigest(dir)?.slice(0, 12) ?? null;
}
