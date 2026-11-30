import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { projectRootDirectories } from '@stim-cli/core/state';
import { declaresAppDependency } from '../workspace/project-files.ts';

export function hasExactMarkers(root: string, exists: (path: string) => boolean = existsSync): boolean {
  return exists(join(root, 'exact.mjs')) && exists(join(root, 'app.json'));
}

export function hasGradleMarkers(root: string, exists: (path: string) => boolean = existsSync): boolean {
  return (
    ['settings.gradle', 'settings.gradle.kts'].some((name) => exists(join(root, name))) &&
    ['gradlew', 'gradlew.bat'].some((name) => exists(join(root, name)))
  );
}

export function hasXcodeContainer(root: string, entries: readonly string[]): boolean {
  return entries.some(
    (name) =>
      (name.endsWith('.xcodeproj') || name.endsWith('.xcworkspace')) &&
      statSync(join(root, name), { throwIfNoEntry: false })?.isDirectory(),
  );
}

function existsOrThrow(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false }) !== undefined;
}

function hasAppDependency(root: string): boolean {
  let text: string;
  try {
    text = readFileSync(join(root, 'package.json'), 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
    throw error;
  }
  return declaresAppDependency(JSON.parse(text));
}

export function builtInProjectFolder(
  root: string,
  lexicalStart: string,
): { type: string; nativeOwner?: string } | null {
  if (hasAppDependency(root)) return { type: 'a React Native or Expo project' };

  const actual = statSync(root, { bigint: true });
  const owners = new Set(projectRootDirectories(dirname(root)));
  if (lexicalStart !== root) {
    for (let dir = dirname(resolve(lexicalStart)); ; dir = dirname(dir)) {
      owners.add(dir);
      if (dirname(dir) === dir) break;
    }
  }
  for (const owner of owners) {
    let manifestError: unknown;
    try {
      if (!hasAppDependency(owner)) continue;
    } catch (error) {
      manifestError = error;
    }
    const ownsRoot = ['ios', 'android'].some((name) => {
      const conventional = statSync(join(owner, name), { throwIfNoEntry: false, bigint: true });
      return conventional?.isDirectory() && conventional.dev === actual.dev && conventional.ino === actual.ino;
    });
    if (ownsRoot) {
      if (manifestError) throw manifestError;
      return { type: 'a native folder owned by a React Native or Expo project', nativeOwner: owner };
    }
  }
  if (hasExactMarkers(root, existsOrThrow)) return { type: 'an Exact project' };
  if (existsOrThrow(join(root, 'Package.swift'))) return { type: 'a Swift package' };
  if (hasGradleMarkers(root, existsOrThrow)) return { type: 'a native Android project' };
  if (hasXcodeContainer(root, readdirSync(root))) return { type: 'an Xcode project' };
  return null;
}
