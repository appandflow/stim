import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, normalize, relative, sep } from 'node:path';
import { isJsonObject } from './state/json-file.ts';
import { projectNodeBin } from './toolchain.ts';

const LOCKFILES = ['pnpm-lock.yaml', 'yarn.lock', 'package-lock.json'] as const;

/**
 * The lockfile that governs the project at `project` inside `root`: the first one found from that directory up to
 * `root`, as package managers resolve their own. `dir` is relative to `root`, `.` for `root` itself.
 */
export function dependencyLockfile(root: string, project = '.'): { dir: string; file: string } | null {
  let dir = normalize(project);
  if (isAbsolute(dir)) return null;
  while (true) {
    const file = LOCKFILES.find((name) => existsSync(join(root, dir, name)));
    if (file) return { dir, file };
    const parent = dirname(dir);
    if (dir === '.' || parent === dir) return null;
    dir = parent;
  }
}

// @ref LLP 0031#install-scripts-count-as-text -- follow names after a package-manager call, never a bare word
const SCRIPT_CALL =
  /\b(?:(?:npm|pnpm|yarn|bun)\b[^;&|\n]*?[ \t](?:run|run-script)[ \t]+(?:-[\w-]+[ \t]+)*|(?:pnpm|yarn|bun)[ \t]+)["']?([\w:.@/][\w:.@/-]*)/g;

const hooks = (name: string) => [`pre${name}`, name, `post${name}`];

/**
 * The scripts an install runs from the `package.json` in `dir`, by name: `install`, `prepare` and `prepublish` with
 * their `pre` and `post` scripts, and every script those call by name through a package manager, with its `pre` and `post` scripts.
 */
export function installScripts(dir: string): Record<string, string> {
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  } catch {
    return {};
  }
  const scripts = isJsonObject(manifest) && isJsonObject(manifest.scripts) ? manifest.scripts : {};
  const text = (name: string) => {
    const value = Object.hasOwn(scripts, name) ? scripts[name] : undefined;
    return typeof value === 'string' ? value : undefined;
  };
  const kept: Record<string, string> = {};
  const seen = new Set<string>();
  const queue = ['install', 'prepare', 'prepublish'].flatMap(hooks);
  for (let name = queue.shift(); name !== undefined; name = queue.shift()) {
    const script = text(name);
    if (seen.has(name) || script === undefined) continue;
    seen.add(name);
    kept[name] = script;
    for (const call of script.matchAll(SCRIPT_CALL)) if (call[1]) queue.push(...hooks(call[1]));
  }
  return kept;
}

/**
 * The existing worker install command and marker identity for the lockfile that governs the project at `project`.
 * `dir` is where the install runs, relative to `root`, and `marker` names the area file that records the install
 * there, so each install directory of a repository keeps its own. The marker identity also names the major of the
 * Node `projectNodeBin` picks for the project's pin, or `path` when it picks none, so that native addons are rebuilt
 * when the pinned Node changes major, and the install scripts of the install directory and the project, so that an
 * edited script runs again.
 */
export function dependencyInstall(
  root: string,
  project = '.',
  env: NodeJS.ProcessEnv = process.env,
): {
  command: 'pnpm' | 'yarn' | 'npm';
  args: string[];
  dir: string;
  marker: string;
  lockfile: string;
  digest: string;
} | null {
  const selected = dependencyLockfile(root, project);
  if (!selected) return null;
  const { dir, file } = selected;
  const command = file === 'pnpm-lock.yaml' ? 'pnpm' : file === 'yarn.lock' ? 'yarn' : 'npm';
  const args = command === 'npm' ? ['ci'] : ['install', '--frozen-lockfile'];
  const bytes = readFileSync(join(root, dir, file));
  const node = projectNodeBin(join(root, project), env, undefined, root)?.version.split('.')[0] ?? 'path';
  return {
    command,
    args,
    dir,
    marker:
      dir === '.'
        ? 'dependencies'
        : `dependencies-${createHash('sha256').update(dir.split(sep).join('/')).digest('hex').slice(0, 16)}`,
    lockfile: createHash('sha256').update(bytes).digest('hex'),
    digest: createHash('sha256')
      .update(bytes)
      .update(JSON.stringify(args))
      .update(`node ${node}`)
      // @ref LLP 0031#the-worker-reinstalls-when-they-change -- an edited install script runs again
      .update(JSON.stringify([installScripts(join(root, dir)), installScripts(join(root, project))]))
      .digest('hex'),
  };
}

/** Whether the worker can reuse this project's dependency install without running the package manager. */
export function reusableDependencies(
  area: string,
  project: string,
  lockfile: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  try {
    const root = realpathSync(join(area, 'src'));
    const selected = realpathSync(join(root, project));
    const path = relative(root, selected);
    if (path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path)) return false;
    const install = dependencyInstall(root, path, env);
    return (
      install?.lockfile === lockfile &&
      existsSync(join(root, install.dir, 'node_modules')) &&
      readFileSync(join(area, install.marker), 'utf8') === install.digest
    );
  } catch {
    return false;
  }
}
