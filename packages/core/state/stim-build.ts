import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

const BUILD_ID = /^[0-9a-f]{12}$/;

/** Whether `tree` is the folder named `build` directly inside `engineRoot`, comparing canonical paths. */
function inEngineStore(tree: string, build: string, engineRoot: string): boolean {
  try {
    const real = realpathSync(tree);
    return basename(real) === build && dirname(real) === realpathSync(engineRoot);
  } catch {
    return false;
  }
}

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

function engineStoreRoot(): string {
  return process.env.STIM_ENGINE_ROOT || join(homedir(), '.stim', 'engine');
}

/**
 * A build's id: the 12-hex build recorded in its engine-store manifest when its tree is a folder of the engine store
 * named by that id, else the first 12 hex characters of its digest. A copy of a store entry is hashed, so its
 * rebuilt code gets its own id.
 */
export function stimBuildId(dir: string, engineRoot: string = engineStoreRoot()): string | null {
  try {
    if (!statSync(dir).isDirectory()) return null;
  } catch {
    return null;
  }
  try {
    const manifest: unknown = JSON.parse(readFileSync(join(dir, '..', '.stim-manifest.json'), 'utf8'));
    if (
      typeof manifest === 'object' &&
      manifest !== null &&
      'build' in manifest &&
      typeof manifest.build === 'string' &&
      BUILD_ID.test(manifest.build) &&
      inEngineStore(join(dir, '..'), manifest.build, engineRoot)
    ) {
      return manifest.build;
    }
  } catch {}
  return stimBuildDigest(dir)?.slice(0, 12) ?? null;
}
