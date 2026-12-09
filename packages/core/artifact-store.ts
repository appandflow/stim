import { existsSync, lstatSync, readdirSync, readlinkSync, realpathSync, utimesSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';

export function artifactIn(dir: string): string | null {
  if (!existsSync(dir)) return null;
  let found;
  try {
    found = readdirSync(dir).find((f) => f.endsWith('.app') || f.endsWith('.apk'));
  } catch {
    return null;
  }
  return found ? join(dir, found) : null;
}

export function resolveArtifact(dir: string): string | null {
  const hit = artifactIn(dir);
  if (!hit) return null;
  try {
    utimesSync(dir, new Date(), new Date());
  } catch {}
  return hit;
}

export interface StoreArtifactOptions {
  runFile: (file: string, args: string[]) => unknown;
  overwrite?: boolean;
  writeMetadata?: (stagingDir: string) => void;
  onRenameError?: (stagingDir: string) => void;
}

/**
 * Whether `artifactPath` and every symbolic link inside it resolve inside `realpath(artifactPath)`.
 * Refuses a missing or symlinked root, absolute link targets, dangling or looping links, and any
 * link (including chained links) whose real target leaves the artifact root.
 */
export function artifactLinksContained(artifactPath: string): boolean {
  let rootStat;
  try {
    rootStat = lstatSync(artifactPath);
  } catch {
    return false;
  }
  if (rootStat.isSymbolicLink()) return false;
  let root: string;
  try {
    root = realpathSync.native(artifactPath);
  } catch {
    return false;
  }
  if (!rootStat.isDirectory()) return true;
  const pending: string[] = [];
  try {
    for (const entry of readdirSync(artifactPath)) pending.push(join(artifactPath, entry));
  } catch {
    return false;
  }
  for (const path of pending) {
    let stat;
    try {
      stat = lstatSync(path);
    } catch {
      return false;
    }
    if (stat.isDirectory()) {
      try {
        for (const entry of readdirSync(path)) pending.push(join(path, entry));
      } catch {
        return false;
      }
    } else if (stat.isSymbolicLink()) {
      let linkTarget: string;
      let resolved: string;
      try {
        linkTarget = readlinkSync(path);
        resolved = realpathSync.native(path);
      } catch {
        return false;
      }
      if (isAbsolute(linkTarget)) return false;
      const inside = relative(root, resolved);
      if (inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return false;
    }
  }
  return true;
}
