import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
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

export class SwiftpmDescriptionError extends Error {}

export interface SwiftpmSourceManifest {
  files: NativeTransferFile[];
  binaries: Set<string>;
}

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
  const binaries = new Set<string>();
  const targets = new Set<string>();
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
        if (target.type === 'binary') {
          if (!target.path.startsWith('remote/archive/')) {
            binaries.add(directory);
            trees.add(directory);
          }
          continue;
        }
        targets.add(directory);
        for (const source of target.sources ?? []) sources.add(resolve(directory, source));
        for (const resource of target.resources ?? []) trees.add(resolve(directory, resource.path));
      }
    }
  } catch (error) {
    signal?.throwIfAborted();
    context?.signal.throwIfAborted();
    if (error instanceof Error && 'reportCleanup' in error) throw error;
    throw new SwiftpmDescriptionError(error instanceof Error ? error.message : String(error));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  const paths = ignored.filter((path) => {
    const file = join(repository, path);
    if (sources.has(file)) return true;
    if (packages.has(dirname(file)) && /^Package(?:@swift-.+)?\.swift$/.test(basename(file))) return true;
    if (/\.(?:h|hh|hpp|hxx|h\+\+|inc|inl|ipp|tpp|modulemap)$/i.test(file))
      for (const target of targets) if (file.startsWith(target + sep)) return true;
    for (const tree of trees) if (file === tree || file.startsWith(tree + sep)) return true;
    return false;
  });
  return { paths, binaries };
}

export async function swiftpmSourceManifest(
  repository: string,
  project: string,
  options: InventoryOptions,
): Promise<SwiftpmSourceManifest> {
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
  const root = join(repository, project);
  const inputs = ignored.length ? await packageInputs(repository, root, ignored, options) : null;
  const files = await sourceManifest(repository, mode !== 'sync', signal, inputs?.paths);
  if (!inputs && !mode && files.some((file) => file.kind === 'link')) {
    const { binaries } = await packageInputs(repository, root, [], options);
    return { files, binaries };
  }
  return { files, binaries: inputs?.binaries ?? new Set() };
}
