import { realpathSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { isPathPrefix, projectRootDirectories } from '@stim-cli/core/state';
import { builtInProjectFolder } from './project-folder.ts';
import type { AndroidProject } from './android-project.ts';
import type { IosOperationScope } from './ios-operation-scope.ts';
import type { IosProject } from './ios-project.ts';
import type { MacosProject } from './macos-project.ts';
import type { WebProject } from './web-project.ts';
import type { ProjectDoctor } from './project-doctor.ts';
import type { ResolvedProjectSettings, SettingsObject } from '../workspace/settings.ts';
import type { ProjectPluginDevServer, ProjectPluginDeviceLogErrors } from '../project-plugin.ts';

/** The dev server a project plugin's manifest declares, with the plugin that declares it. */
export interface PluginDevServerSource {
  package: string;
  /** The plugin directory, where a bare executable name is looked up on PATH from. */
  dir: string;
  devServer: ProjectPluginDevServer;
}

export type ProjectPlatform = 'ios' | 'android' | 'macos' | 'windows' | 'linux' | 'web';
type ProjectOperation = 'ios' | 'android' | 'macos' | 'dev-server' | 'web';

interface ProjectProblem {
  kind: 'not-an-app' | 'unreadable' | 'ambiguous';
  message: string;
  remedy: string;
  unsupported?: true;
}

interface ProjectMatch {
  root: 'explicit' | 'candidate' | false;
  application: boolean;
  /** The folder ends the search for a project root above it: a project of a type Stim serves only once turned on. */
  stops?: boolean;
  // @ref LLP 0023#frozen-and-experimental-plugin-kinds -- a yielding match serves an operation only when no other match does
  yields?: boolean;
  iosModulePackage?: string;
  /** The plugin package whose module builds Android, for a module-built Android target. */
  androidModulePackage?: string;
  /** The match's `doctor` imports plugin code. */
  doctorLoadsModule?: boolean;
  /** The match is an application without its module: it declares an Android or macOS build command. */
  recognizesWithoutIos?: boolean;
  iosModuleRefusal?: { problem: ProjectProblem; nativeOwner?: string };
  androidModuleRefusal?: { problem: ProjectProblem; nativeOwner?: string };
  ownedRoots?: readonly string[];
  /** `ownedRoots` stay this project's even when one holds a project of its own. */
  holdsOwnedRoots?: boolean;
  platforms(resolved: ResolvedProjectSettings): ProjectPlatform[];
  android?(resolved: ResolvedProjectSettings, scope?: IosOperationScope): Promise<AndroidProject>;
  ios?(settings: SettingsObject, scope?: IosOperationScope): Promise<IosProject>;
  macos?(): Promise<MacosProject>;
  web?(): Promise<WebProject>;
  /** `operations` are the operations this match was selected for at the root. */
  doctor?(operations?: readonly ProjectOperation[]): Promise<ProjectDoctor>;
  validate?(operation: ProjectOperation): ProjectProblem | null | undefined;
  /** The plugin dev server that serves `dev-server`, when this match serves it with one. */
  devServer?: PluginDevServerSource;
  /** The device log lines of the plugin's app that are app errors, when a plugin match declares them. */
  deviceLogErrors?: ProjectPluginDeviceLogErrors;
}

export interface ProjectIntegration {
  id: string;
  /** Whether its matches may set `holdsOwnedRoots`; only such integrations are inspected in the folders above a root. */
  holdsOwnedRoots?: boolean;
  inspect(root: string, lexicalStart?: string): ProjectMatch | null;
}

export interface ProjectRegistry {
  findProjectRoot(startDir: string, lexicalStart?: string | null): string | null;
  projectProblem(root: string, operation: ProjectOperation, lexicalStart?: string | null): ProjectProblem | null;
  selectAndroid(
    root: string,
    lexicalStart?: string | null,
  ):
    | {
        id: string;
        androidModulePackage?: string;
        load: (resolved: ResolvedProjectSettings, scope?: IosOperationScope) => Promise<AndroidProject>;
      }
    | { problem: ProjectProblem };
  selectIos(
    root: string,
    lexicalStart?: string | null,
  ):
    | {
        id: string;
        iosModulePackage?: string;
        load: (settings: SettingsObject, scope?: IosOperationScope) => Promise<IosProject>;
      }
    | { problem: ProjectProblem };
  selectMacos(root: string): { load: () => Promise<MacosProject> } | { problem: ProjectProblem };
  selectWeb(root: string): { load: () => Promise<WebProject> } | { problem: ProjectProblem };
  selectDoctor(
    root: string,
    platform?: 'ios' | 'android',
    lexicalStart?: string | null,
  ): {
    load: (withoutModules?: boolean) => Promise<ProjectDoctor[]>;
    platforms: ('ios' | 'android')[];
    problem: ProjectProblem | null;
  };
  isMobileProject(root: string): boolean;
  keepsWorkspace(root: string): boolean;
  /** The folder above `root` whose project owns `root` or a folder above it (a plugin's `ownedDirs`), or null. */
  ownerOf(root: string): string | null;
  /** The detected platforms, and whether an integration of the app serves `dev-server` (Metro), from one inspection. */
  detectProject(root: string, resolved: ResolvedProjectSettings): { platforms: ProjectPlatform[]; devServer: boolean };
  /** The plugin dev server of the integration selected for `dev-server` at `root`, or null for none or a built-in. */
  pluginDevServer(root: string): PluginDevServerSource | null;
  /** The device log errors of the plugin selected for `platform` at `root`, or null for none or a built-in. */
  pluginDeviceLogErrors(root: string, platform: 'ios' | 'android'): ProjectPluginDeviceLogErrors | null;
}

function canonicalPath(path: string): string {
  try {
    return realpathSync.native(resolve(path));
  } catch {
    return resolve(path);
  }
}

function operationSelection(
  root: string,
  matches: readonly (ProjectMatch & { id: string })[],
  operation: ProjectOperation,
): { match: ProjectMatch & { id: string } } | { problem: ProjectProblem } {
  const results = matches.flatMap((match) => {
    const problem = match.validate?.(operation);
    return problem === undefined ? [] : [{ match, problem }];
  });
  const unreadable = results.find(({ problem }) => problem?.kind === 'unreadable');
  if (unreadable?.problem) return { problem: unreadable.problem };
  const serving = results.filter(({ problem }) => problem === null);
  const bundled = serving.filter(({ match }) => !match.yields);
  const providers = bundled.length ? bundled : serving;
  if (providers.length > 1)
    return {
      problem: {
        kind: 'ambiguous',
        message: `Multiple project integrations support ${operation} at ${root}: ${providers.map(({ match }) => match.id).join(', ')}.`,
        remedy: 'Run this from the directory of the app you intend to use, with one integration for this operation.',
      },
    };
  if (providers.length === 1) {
    const { match } = providers[0]!;
    // @ref LLP 0023#frozen-and-experimental-plugin-kinds -- module iOS is admitted only outside built-in project folders
    if (operation === 'ios' && match.iosModuleRefusal) return { problem: match.iosModuleRefusal.problem };
    if (operation === 'android' && match.androidModuleRefusal) return { problem: match.androidModuleRefusal.problem };
    return { match };
  }
  return {
    problem: (results.find(({ match }) => match.application) ?? results[0])?.problem ?? {
      kind: 'not-an-app',
      message: `No project integration supports ${operation} at ${root}.`,
      remedy: 'Run this from the directory of a supported app.',
    },
  };
}

type ModulePlatform = 'iOS' | 'Android';

export function moduleIosProblem(
  root: string,
  plugin: string,
  lexicalStart: string = root,
  platform: ModulePlatform = 'iOS',
): ProjectProblem | null {
  return moduleIosRefusal(canonicalPath(root), plugin, lexicalStart, platform)?.problem ?? null;
}

function moduleIosRefusal(
  root: string,
  plugin: string,
  from: string,
  platform: ModulePlatform = 'iOS',
): ProjectMatch['iosModuleRefusal'] {
  try {
    const project = builtInProjectFolder(root, from);
    if (!project) return undefined;
    return {
      nativeOwner: project.nativeOwner,
      problem: {
        kind: 'not-an-app',
        message: `The plugin ${plugin} cannot serve ${platform} at ${root}. Stim recognises this as ${project.type}.`,
        remedy: 'Run the plugin from its own project folder.',
      },
    };
  } catch (error) {
    return {
      problem: {
        kind: 'unreadable',
        message: `Stim cannot determine the project type at ${root}: ${error instanceof Error ? error.message : String(error)}`,
        remedy: 'Fix access to the project files and try again.',
      },
    };
  }
}

export function moduleProjectAdmission(
  root: string,
  plugin: string,
  from: string,
  { recognizesWithoutIos }: Pick<ProjectMatch, 'recognizesWithoutIos'>,
): { iosModuleRefusal: ProjectMatch['iosModuleRefusal']; rootRefused: boolean } {
  const canonicalRoot = canonicalPath(root);
  const iosModuleRefusal = moduleIosRefusal(canonicalRoot, plugin, from);
  const nativeOwner = iosModuleRefusal?.nativeOwner;
  const rootRefused =
    !!iosModuleRefusal &&
    (!recognizesWithoutIos || (!!nativeOwner && isPathPrefix(canonicalPath(nativeOwner), canonicalRoot)));
  return { iosModuleRefusal, rootRefused };
}

function operationProblem(
  root: string,
  matches: readonly (ProjectMatch & { id: string })[],
  operation: ProjectOperation,
): ProjectProblem | null {
  const selected = operationSelection(root, matches, operation);
  return 'problem' in selected ? selected.problem : null;
}

function doctorSelection(
  root: string,
  matches: readonly (ProjectMatch & { id: string })[],
  platform?: 'ios' | 'android',
  ownership: ProjectProblem | null = null,
): ReturnType<ProjectRegistry['selectDoctor']> {
  const operations: ProjectOperation[] = platform ? [platform] : ['ios', 'android', 'macos', 'dev-server'];
  const selected = operations.map((operation) => ({
    operation,
    result: operationSelection(root, matches, operation),
  }));
  const accepted = selected.flatMap(({ operation, result }) =>
    'match' in result && result.match.application ? [{ operation, match: result.match }] : [],
  );
  const invalid = selected.flatMap(({ result }) => ('problem' in result ? [result.problem] : []));
  const problem =
    ownership ??
    invalid.find((value) => value.kind === 'unreadable' || value.kind === 'ambiguous') ??
    (accepted.length
      ? null
      : (invalid[0] ?? {
          kind: 'not-an-app' as const,
          message: `No project integration recognizes an application at ${root}.`,
          remedy: 'Run this from the directory of a supported app.',
        }));
  const providers = new Map<string, { match: ProjectMatch & { id: string }; operations: ProjectOperation[] }>();
  for (const { operation, match } of accepted) {
    const provider = providers.get(match.id) ?? { match, operations: [] };
    provider.operations.push(operation);
    providers.set(match.id, provider);
  }
  return {
    problem,
    platforms: problem
      ? []
      : accepted.flatMap(({ operation }) => (operation === 'ios' || operation === 'android' ? [operation] : [])),
    load: async (withoutModules = false) =>
      problem
        ? []
        : Promise.all(
            [...providers.values()].flatMap(({ match, operations: served }) =>
              match.doctor &&
              !(withoutModules && (match.iosModulePackage || match.androidModulePackage || match.doctorLoadsModule))
                ? [match.doctor(served)]
                : [],
            ),
          ),
  };
}

function projectMatches(integrations: readonly ProjectIntegration[], root: string, from: string) {
  return integrations.flatMap((integration) => {
    const match = integration.inspect(root, from);
    if (!match) return [];
    const modulePackage = match.iosModulePackage ?? match.androidModulePackage;
    const admission = modulePackage && moduleProjectAdmission(root, modulePackage, from, match);
    const androidModuleRefusal =
      admission &&
      admission.iosModuleRefusal &&
      match.androidModulePackage &&
      moduleIosRefusal(canonicalPath(root), match.androidModulePackage, from, 'Android');
    return [
      {
        id: integration.id,
        ...match,
        ...(admission &&
          admission.iosModuleRefusal &&
          match.iosModulePackage && { iosModuleRefusal: admission.iosModuleRefusal }),
        ...(androidModuleRefusal && { androidModuleRefusal }),
        ...(admission && admission.rootRefused && { root: false as const, application: false }),
      },
    ];
  });
}

export function createProjectRegistry(integrations: readonly ProjectIntegration[]): ProjectRegistry {
  const inspect = (root: string, from = root) => projectMatches(integrations, root, from);

  function inspectRoot(from: string, lexicalStart: string | null = from) {
    const root = canonicalPath(from);
    const matches = inspect(root, resolve(lexicalStart ?? from));
    if (lexicalStart === null) {
      for (const match of matches) {
        // @ref LLP 0023#frozen-and-experimental-plugin-kinds -- an unverified project path loads no plugin code
        if (match.doctorLoadsModule) delete match.doctor;
        if (match.iosModulePackage && !match.iosModuleRefusal)
          match.iosModuleRefusal = {
            problem: {
              kind: 'not-an-app',
              message: `Stim cannot verify the supplied project path for the iOS plugin ${match.iosModulePackage}.`,
              remedy:
                'Upgrade the stim package in the SDK caller and pass the original project directory as projectRoot.',
            },
          };
        if (match.androidModulePackage && !match.androidModuleRefusal)
          match.androidModuleRefusal = {
            problem: {
              kind: 'not-an-app',
              message: `Stim cannot verify the supplied project path for the Android plugin ${match.androidModulePackage}.`,
              remedy:
                'Upgrade the stim package in the SDK caller and pass the original project directory as projectRoot.',
            },
          };
      }
    }
    return { root, matches };
  }

  // @ref LLP 0023#project-plugin-detection -- a folder a plugin owns is never a root of its own, whatever it holds
  /** The nearest folder above `root` whose project holds `root`, or a folder above it, among its owned roots; else null. */
  function holdingAncestor(root: string): string | null {
    const holders = integrations.filter((integration) => integration.holdsOwnedRoots);
    if (!holders.length) return null;
    const own = canonicalPath(root);
    for (const dir of projectRootDirectories(dirname(own))) {
      if (dir === own) return null;
      const holds = projectMatches(holders, dir, dir).some(
        (match) =>
          match.root &&
          match.holdsOwnedRoots &&
          match.ownedRoots?.some((owned) => isPathPrefix(canonicalPath(owned), own)),
      );
      if (holds) return dir;
    }
    return null;
  }

  function findProjectRoot(startDir: string, lexicalStart: string | null = startDir, read = inspect): string | null {
    let candidates: string[] = [];
    for (const root of projectRootDirectories(startDir)) {
      const matches = read(root, lexicalStart ?? startDir);
      const owner = excludedNativeOwner(matches);
      if (owner) return candidates[0] ?? owner;
      const owned = new Set(matches.flatMap((match) => match.ownedRoots ?? []).map(canonicalPath));
      const held = matches
        .flatMap((match) => (match.holdsOwnedRoots ? (match.ownedRoots ?? []) : []))
        .map(canonicalPath);
      if (owned.size)
        candidates = candidates.filter((candidate) => {
          const path = canonicalPath(candidate);
          return !owned.has(path) && !held.some((dir) => isPathPrefix(dir, path));
        });
      const explicit = matches.some((match) => match.root === 'explicit');
      if (explicit && holdingAncestor(root)) continue;
      if (explicit) return candidates[0] ?? root;
      if (matches.some((match) => match.root === 'candidate')) candidates.push(root);
      if (matches.some((match) => match.stops)) return candidates[0] ?? null;
    }
    return candidates[0] ?? null;
  }

  function excludedNativeOwner(matches: ReturnType<typeof inspect>): string | undefined {
    if (matches.some((match) => match.root === 'explicit' && match.application)) return undefined;
    const refusal = matches
      .filter((match) => !match.root)
      .map((match) => match.iosModuleRefusal ?? match.androidModuleRefusal)
      .find((each) => each?.nativeOwner);
    const owner = refusal?.nativeOwner;
    return owner && canonicalPath(owner);
  }

  function ownedRootProblem(root: string, matches: ReturnType<typeof inspect>): ProjectProblem | null {
    const holder = matches.some((match) => match.root === 'explicit') ? holdingAncestor(root) : null;
    if (holder)
      return {
        kind: 'not-an-app',
        message: `${root} belongs to the project at ${holder}.`,
        remedy: `Run this from ${holder}.`,
      };
    if (matches.some((match) => match.root === 'candidate')) {
      const owner =
        excludedNativeOwner(matches) ??
        (matches.some((match) => match.root === 'explicit')
          ? null
          : findProjectRoot(root, root, (dir, from) => (dir === root ? matches : inspect(dir, from))));
      if (owner !== null && owner !== root)
        return {
          kind: 'not-an-app',
          message: `${root} belongs to the project at ${owner}.`,
          remedy: `Run this from ${owner}.`,
        };
    }
    return null;
  }

  function projectProblem(
    from: string,
    operation: ProjectOperation,
    lexicalStart?: string | null,
  ): ProjectProblem | null {
    const { root, matches } = inspectRoot(from, lexicalStart);
    return ownedRootProblem(root, matches) ?? operationProblem(root, matches, operation);
  }

  function selectAndroid(from: string, lexicalStart?: string | null): ReturnType<ProjectRegistry['selectAndroid']> {
    const { root, matches } = inspectRoot(from, lexicalStart);
    const problem = ownedRootProblem(root, matches);
    if (problem) return { problem };
    const selected = operationSelection(root, matches, 'android');
    if ('problem' in selected) return selected;
    if (selected.match.android) {
      const { id, androidModulePackage, android: load } = selected.match;
      return { id, ...(androidModulePackage && { androidModulePackage }), load };
    }
    return {
      problem: {
        kind: 'not-an-app',
        message: `The ${selected.match.id} integration does not provide an Android operation.`,
        remedy: 'Use an integration with an Android build and runtime recipe.',
      },
    };
  }

  function selectMacos(from: string): ReturnType<ProjectRegistry['selectMacos']> {
    const { root, matches } = inspectRoot(from);
    const problem = ownedRootProblem(root, matches);
    if (problem) return { problem };
    const selected = operationSelection(root, matches, 'macos');
    if ('problem' in selected) return selected;
    if (selected.match.macos) return { load: selected.match.macos };
    return {
      problem: {
        kind: 'not-an-app',
        message: `The ${selected.match.id} integration does not provide a macOS operation.`,
        remedy: 'Use an integration with a macOS build recipe.',
      },
    };
  }

  function pluginDevServer(from: string): PluginDevServerSource | null {
    const { root, matches } = inspectRoot(from);
    if (ownedRootProblem(root, matches)) return null;
    const selected = operationSelection(root, matches, 'dev-server');
    return 'match' in selected ? (selected.match.devServer ?? null) : null;
  }

  function pluginDeviceLogErrors(from: string, platform: 'ios' | 'android'): ProjectPluginDeviceLogErrors | null {
    const { root, matches } = inspectRoot(from);
    if (ownedRootProblem(root, matches)) return null;
    const selected = operationSelection(root, matches, platform);
    return 'match' in selected ? (selected.match.deviceLogErrors ?? null) : null;
  }

  function selectWeb(from: string): ReturnType<ProjectRegistry['selectWeb']> {
    const { root, matches } = inspectRoot(from);
    const problem = ownedRootProblem(root, matches);
    if (problem) return { problem };
    const selected = operationSelection(root, matches, 'web');
    if ('problem' in selected) return selected;
    if (selected.match.web) return { load: selected.match.web };
    return {
      problem: {
        kind: 'not-an-app',
        message: `The ${selected.match.id} integration does not provide a web operation.`,
        remedy: 'Use an integration with a web runtime recipe.',
      },
    };
  }

  function selectIos(from: string, lexicalStart?: string | null): ReturnType<ProjectRegistry['selectIos']> {
    const { root, matches } = inspectRoot(from, lexicalStart);
    const problem = ownedRootProblem(root, matches);
    if (problem) return { problem };
    const selected = operationSelection(root, matches, 'ios');
    if ('problem' in selected) return selected;
    if (selected.match.ios) {
      const { id, iosModulePackage, ios: load } = selected.match;
      return { id, ...(iosModulePackage && { iosModulePackage }), load };
    }
    return {
      problem: {
        kind: 'not-an-app',
        message: `The ${selected.match.id} integration does not provide an iOS operation.`,
        remedy: 'Use an integration with an iOS build and runtime recipe.',
      },
    };
  }

  function isMobileProject(from: string): boolean {
    const { root, matches } = inspectRoot(from);
    return (
      !excludedNativeOwner(matches) &&
      ownedRootProblem(root, matches) === null &&
      (operationProblem(root, matches, 'ios') === null || operationProblem(root, matches, 'android') === null)
    );
  }

  function selectDoctor(
    from: string,
    platform?: 'ios' | 'android',
    lexicalStart?: string | null,
  ): ReturnType<ProjectRegistry['selectDoctor']> {
    const { root, matches } = inspectRoot(from, lexicalStart);
    return doctorSelection(root, matches, platform, ownedRootProblem(root, matches));
  }

  function keepsWorkspace(root: string): boolean {
    const { matches } = inspectRoot(root);
    return (
      matches.some((match) => match.application) ||
      (['ios', 'android', 'dev-server'] as const).some(
        (operation) => operationProblem(root, matches, operation)?.kind === 'unreadable',
      )
    );
  }

  function platformsOf(matches: readonly ProjectMatch[], resolved: ResolvedProjectSettings): ProjectPlatform[] {
    const platforms = new Set(
      matches.flatMap((match) => {
        const detected = match.platforms(resolved);
        return detected.filter(
          (platform) =>
            !(platform === 'ios' && match.iosModuleRefusal) && !(platform === 'android' && match.androidModuleRefusal),
        );
      }),
    );
    const ordered: ProjectPlatform[] = ['ios', 'android', 'macos', 'windows', 'linux', 'web'];
    return ordered.filter((platform) => platforms.has(platform));
  }

  function detectProject(
    from: string,
    resolved: ResolvedProjectSettings,
  ): ReturnType<ProjectRegistry['detectProject']> {
    const { root, matches } = inspectRoot(from);
    const devServer =
      (ownedRootProblem(root, matches) ?? operationProblem(root, matches, 'dev-server'))?.kind !== 'not-an-app';
    return { platforms: platformsOf(matches, resolved), devServer };
  }

  return {
    findProjectRoot,
    projectProblem,
    selectAndroid,
    selectIos,
    selectMacos,
    selectWeb,
    selectDoctor,
    isMobileProject,
    keepsWorkspace,
    ownerOf: holdingAncestor,
    detectProject,
    pluginDevServer,
    pluginDeviceLogErrors,
  };
}
