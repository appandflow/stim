import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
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

export function builtInProjectFolder(root: string): string | null {
  if (hasAppDependency(root)) return 'a React Native or Expo project';
  const actual = statSync(root, { bigint: true });
  for (const owner of projectRootDirectories(dirname(root))) {
    const ownsRoot = ['ios', 'android'].some((name) => {
      const conventional = statSync(join(owner, name), { throwIfNoEntry: false, bigint: true });
      return conventional?.isDirectory() && conventional.dev === actual.dev && conventional.ino === actual.ino;
    });
    if (ownsRoot && hasAppDependency(owner)) return 'a native folder owned by a React Native or Expo project';
  }
  if (hasExactMarkers(root, existsOrThrow)) return 'an Exact project';
  if (existsOrThrow(join(root, 'Package.swift'))) return 'a Swift package';
  if (hasGradleMarkers(root, existsOrThrow)) return 'a native Android project';
  if (hasXcodeContainer(root, readdirSync(root))) return 'an Xcode project';
  return null;
}
