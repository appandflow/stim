import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { StimContext } from '@stim-cli/core';
import { getExecutor } from '../exec.ts';
import { sourceManifest, type NativeTransferFile } from '../offload/native-source.ts';
import { gitAsync } from '../workspace/git.ts';

interface PackageDescription {
  dependencies: { type: string; path?: string }[];
  targets: {
    type: string;
    path: string;
    sources?: string[];
    resources?: { path: string }[];
  }[];
}

const excluded = /^(?:\.build|DerivedData|node_modules|\.git|\.env(?:\..*)?)$/i;

interface InventoryOptions {
  signal?: AbortSignal;
  context?: StimContext;
  mode?: 'sync' | 'plan';
}

async function packageInputs(
  repository: string,
  root: string,
  ignored: string[],
  { signal, context }: InventoryOptions,
) {
  const sources = new Set<string>();
  const trees = new Set<string>();
  const packages = new Set([root]);
  const scratch = await mkdtemp(join(tmpdir(), 'stim-swiftpm-describe-'));
  try {
    for (const cwd of packages) {
      const description: PackageDescription = JSON.parse(
        await getExecutor().runFileAsync(
          'swift',
          ['package', '--scratch-path', scratch, 'describe', '--type', 'json'],
          {
            cwd,
            signal,
            timeoutMs: 120_000,
            declareFor: context,
          },
        ),
      );
      for (const dependency of description.dependencies) {
        if (dependency.type !== 'fileSystem' || !dependency.path) continue;
        const path = await realpath(resolve(cwd, dependency.path));
        const local = relative(repository, path);
        if (!isAbsolute(local) && !local.split(sep).some((part) => part === '..' || excluded.test(part)))
          packages.add(path);
      }
      for (const target of description.targets) {
        const directory = resolve(cwd, target.path);
        // SwiftPM describe represents a URL binary as a synthetic remote/archive path.
        if (target.type === 'binary' && !target.path.startsWith('remote/archive/')) trees.add(directory);
        for (const source of target.sources ?? []) sources.add(resolve(directory, source));
        for (const resource of target.resources ?? []) trees.add(resolve(directory, resource.path));
      }
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  return ignored.filter((path) => {
    const file = join(repository, path);
    if (sources.has(file)) return true;
    for (const tree of trees) if (file === tree || file.startsWith(tree + sep)) return true;
    return false;
  });
}

export async function swiftpmSourceManifest(
  repository: string,
  project: string,
  options: InventoryOptions,
): Promise<NativeTransferFile[]> {
  const { signal, mode } = options;
  const listed = await gitAsync(
    repository,
    [
      'ls-files',
      '-z',
      '-oi',
      '--exclude-standard',
      '--',
      ':(exclude,glob,icase)**/.build/**',
      ':(exclude,glob,icase)**/DerivedData/**',
      ':(exclude,glob,icase)**/node_modules/**',
    ],
    { untrimmed: true, signal, timeoutMs: 120_000 },
  );
  const ignored = listed.split('\0').filter((path) => path && !path.split('/').some((part) => excluded.test(part)));
  if (mode === 'plan' && ignored.length)
    throw new Error('A plan cannot evaluate Package.swift to identify ignored inputs.');
  const inputs = ignored.length ? await packageInputs(repository, join(repository, project), ignored, options) : [];
  return sourceManifest(repository, mode !== 'sync', signal, inputs);
}
