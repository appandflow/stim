import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, normalize, relative, sep } from 'node:path';
import { projectNodeBin } from './toolchain.ts';

const LOCKFILES = ['pnpm-lock.yaml', 'yarn.lock', 'package-lock.json'] as const;

function containedDir(canonicalRoot: string, candidate: string): string | null {
  try {
    const real = realpathSync(candidate);
    const rel = relative(canonicalRoot, real);
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
    return lstatSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

function containedFile(canonicalRoot: string, candidate: string): string | null {
  try {
    const real = realpathSync(candidate);
    const rel = relative(canonicalRoot, real);
    if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
    return lstatSync(real).isFile() ? real : null;
  } catch {
    return null;
  }
}

/**
 * The lockfile that governs the project at `project` inside `root`: the first one found from that directory up to
 * `root`, as package managers resolve their own. `dir` is relative to `root`, `.` for `root` itself.
 */
export function dependencyLockfile(
  root: string,
  project = '.',
  includeBun = false,
): { dir: string; file: string } | null {
  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(root);
  } catch {
    return null;
  }
  const files = includeBun ? ['bun.lock', 'bun.lockb', ...LOCKFILES] : LOCKFILES;
  let dir = normalize(project);
  if (isAbsolute(dir) || dir === '..' || dir.startsWith(`..${sep}`)) return null;
  while (true) {
    if (containedDir(canonicalRoot, join(canonicalRoot, dir))) {
      const file = files.find((name) => containedFile(canonicalRoot, join(canonicalRoot, dir, name)) !== null);
      if (file) return { dir, file };
    }
    const parent = dirname(dir);
    if (dir === '.' || parent === dir) return null;
    dir = parent;
  }
}

/**
 * The existing worker install command and marker identity for the lockfile that governs the project at `project`.
 * `dir` is where the install runs, relative to `root`, and `marker` names the area file that records the install
 * there, so each install directory of a repository keeps its own. The marker identity also names the major of the
 * Node `projectNodeBin` picks for the project's pin, or `path` when it picks none, so that native addons are rebuilt
 * when the pinned Node changes major.
 */
export function dependencyInstall(
  root: string,
  project = '.',
  env: NodeJS.ProcessEnv = process.env,
  bun?: string,
): {
  command: string;
  args: string[];
  dir: string;
  marker: string;
  lockfile: string;
  digest: string;
} | null {
  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(root);
  } catch {
    return null;
  }
  const selected = dependencyLockfile(canonicalRoot, project, !!bun);
  if (!selected) return null;
  const { dir, file } = selected;
  const lockPath = containedFile(canonicalRoot, join(canonicalRoot, dir, file));
  if (!lockPath) return null;
  const command =
    bun && file.startsWith('bun.lock')
      ? bun
      : file === 'pnpm-lock.yaml'
        ? 'pnpm'
        : file === 'yarn.lock'
          ? 'yarn'
          : 'npm';
  const args = command === 'npm' ? ['ci'] : ['install', '--frozen-lockfile'];
  const bytes = readFileSync(lockPath);
  const node =
    projectNodeBin(join(canonicalRoot, project), env, undefined, canonicalRoot)?.version.split('.')[0] ?? 'path';
  return {
    command,
    args,
    dir,
    marker:
      dir === '.'
        ? 'dependencies'
        : `dependencies-${createHash('sha256').update(dir.split(sep).join('/')).digest('hex').slice(0, 16)}`,
    lockfile: createHash('sha256').update(bytes).digest('hex'),
    get digest() {
      const hash = createHash('sha256').update(bytes).update(JSON.stringify(args)).update(`node ${node}`);
      if (command === bun) hash.update(command);
      const installed = containedFile(canonicalRoot, join(canonicalRoot, dir, 'node_modules', '.package-lock.json'));
      if (command === 'npm' && installed) hash.update(readFileSync(installed));
      return hash.digest('hex');
    },
  };
}

/** Whether the worker can reuse this project's dependency install without running the package manager. */
export function reusableDependencies(
  area: string,
  project: string,
  lockfile: string,
  env: NodeJS.ProcessEnv = process.env,
  bun?: string,
): boolean {
  try {
    const root = realpathSync(join(area, 'src'));
    const selected = realpathSync(join(root, project));
    const path = relative(root, selected);
    if (path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path)) return false;
    const install = dependencyInstall(root, path, env, bun);
    return (
      install?.lockfile === lockfile &&
      existsSync(join(root, install.dir, 'node_modules')) &&
      readFileSync(join(area, install.marker), 'utf8') === install.digest
    );
  } catch {
    return false;
  }
}
