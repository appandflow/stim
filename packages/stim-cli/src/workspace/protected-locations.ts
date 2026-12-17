import { realpathSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { relative, sep } from 'node:path';

const TEMPORARY = ['/tmp', '/var/tmp', '/var/folders'];

interface Roots {
  home: string;
  temps: readonly string[];
}

function defaultRoots(): Roots {
  return { home: homedir(), temps: [tmpdir(), ...TEMPORARY] };
}

function real(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

function location(path: string, roots: Roots): 'temporary' | 'home-dot-folder' | 'home' | null {
  const target = real(path);
  if (target === null) return 'temporary';
  const inside = (folder: string) => target === folder || target.startsWith(`${folder}${sep}`);
  if (roots.temps.some((folder) => inside(real(folder) ?? folder))) return 'temporary';
  const home = real(roots.home) ?? roots.home;
  if (target === home || !inside(home)) return null;
  return relative(home, target).split(sep)[0]?.startsWith('.') === true ? 'home-dot-folder' : 'home';
}

// @ref LLP 0004#scope -- other tools own worktrees under temp and home dot-folders
/**
 * Whether a path lies under the system temporary directory, or under a dot-folder directly inside the home directory
 * (`~/.codex`, `~/.config`, `~/.exact`): other tools own what is there, so Stim never acts on it. A path that does not
 * resolve counts as protected.
 */
export function isProtectedLocation(path: string, roots: Roots = defaultRoots()): boolean {
  const where = location(path, roots);
  return where === 'temporary' || where === 'home-dot-folder';
}

// @ref LLP 0004#a-linked-worktree-in-another-tools-folder-is-reduced -- inside the home directory, on its volume
/**
 * Whether a path resolves inside the home directory, on the home directory's volume, and not under the system temporary
 * directory. A path that does not resolve is not.
 */
export function isHomeLocation(path: string, roots: Roots = defaultRoots()): boolean {
  const where = location(path, roots);
  if (where !== 'home' && where !== 'home-dot-folder') return false;
  try {
    return statSync(path).dev === statSync(roots.home).dev;
  } catch {
    return false;
  }
}
