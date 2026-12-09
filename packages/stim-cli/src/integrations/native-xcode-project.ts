import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  XcodeProjectError,
  buildConfigurations,
  buildSettings,
  pbxReferences,
  pbxString,
  readProject,
  readSchemes,
  readWorkspace,
  targets,
  type BuildConfiguration,
  type ConfigurationOwner,
  type PbxObject,
  type ProjectGraph,
  type Target,
} from 'xcode-project';
import type { XcodeProject } from '../engine/xcode.ts';
import { hasXcodeContainer } from './project-folder.ts';
import type { ProjectIntegration } from './project-registry.ts';
import { declaresAppDependency, readPackageJson } from '../workspace/project-files.ts';

export { pbxReferences, pbxString };

export interface NativeXcodeModel {
  path: string;
  directory: string;
  format: 'pbxproj' | 'xcproj';
  objects: Map<string, PbxObject>;
  project: PbxObject;
}

export interface NativeXcodeSelection {
  container: XcodeProject & { path: string; flag: string; dir: string };
  projects: NativeXcodeModel[];
  scheme: string;
  targetId: string;
  targetName: string;
  targetProject: NativeXcodeModel;
  configuration: string;
  settings: Record<string, unknown>;
  platform: 'ios' | 'unknown';
  schemePath: string | null;
  schemeBuildScripts: boolean;
  workspacePackages?: boolean;
}

interface NativeScheme {
  name: string;
  path: string | null;
  target: string;
  project: NativeXcodeModel;
  buildScripts: boolean;
}

interface NativeContainer {
  path: string;
  projects: NativeXcodeModel[];
  packages?: boolean;
  schemes: NativeScheme[];
}

export class NativeXcodeError extends Error {
  readonly code = 'STIM_BAD_ARG';
  readonly remedy: string;
  readonly unsupported: boolean;
  constructor(message: string, remedy: string, unsupported = false) {
    super(message);
    this.remedy = remedy;
    this.unsupported = unsupported;
  }
}

const REPAIR_XCODE_REMEDY = 'Repair the project/workspace and its referenced files in Xcode, then retry.';

function asNativeXcodeError(error: unknown): NativeXcodeError | null {
  if (error instanceof NativeXcodeError) return error;
  if (error instanceof XcodeProjectError)
    return new NativeXcodeError(
      error.message,
      error.code === 'not-found' ? REPAIR_XCODE_REMEDY : error.remedy,
      error.unsupported,
    );
  return null;
}

function projectGraph(project: NativeXcodeModel): ProjectGraph {
  return { root: project.project, objects: project.objects };
}

// @ref LLP 0014#native-xcode-projects-in-either-file-format -- both files refuse; project.xcproj maps to the pbxproj graph
function readNativeXcodeModel(path: string): NativeXcodeModel {
  const { path: bundlePath, directory, format, objects, root } = readProject(path);
  return { path: bundlePath, directory, format, objects, project: root };
}

type PlatformSettings = Partial<
  Record<'SDKROOT' | 'SUPPORTED_PLATFORMS' | 'IPHONEOS_DEPLOYMENT_TARGET', string | null>
> & { unresolved?: boolean };
const PLATFORM_KEYS = ['SDKROOT', 'SUPPORTED_PLATFORMS', 'IPHONEOS_DEPLOYMENT_TARGET'] as const;
const UNKNOWN_PLATFORM_SETTINGS: PlatformSettings = { unresolved: true };

function configurationPath(project: NativeXcodeModel, reference: string): string | null {
  const seen = new Set<string>();
  const visit = (id: string, base: string): string | null => {
    if (seen.has(id)) return null;
    seen.add(id);
    const entry = project.objects.get(id);
    if (!entry) return null;
    const value = pbxString(entry.path) ?? '';
    if (value.includes('$')) return null;
    const tree = pbxString(entry.sourceTree) ?? '<group>';
    const path =
      tree === '<group>'
        ? resolve(base, value)
        : tree === 'SOURCE_ROOT'
          ? resolve(project.directory, value)
          : tree === '<absolute>' && isAbsolute(value)
            ? value
            : null;
    if (path === null || id === reference) return path;
    for (const child of pbxReferences(entry.children)) {
      const found = visit(child, path);
      if (found !== null) return found;
    }
    return null;
  };
  return visit(pbxString(project.project.mainGroup) ?? '', project.directory);
}

function baseConfigurationPath(project: NativeXcodeModel, config: BuildConfiguration): string | null | undefined {
  if (config.baseConfigurationReference) return configurationPath(project, config.baseConfigurationReference);
  if (!config.baseConfigurationAnchor) return undefined;
  if (config.baseConfigurationRelativePath?.includes('$')) return null;
  const anchor = configurationPath(project, config.baseConfigurationAnchor);
  if (!anchor) return null;
  return config.baseConfigurationRelativePath ? resolve(anchor, config.baseConfigurationRelativePath) : anchor;
}

function configurationPlatforms(path: string, active = new Set<string>()): PlatformSettings {
  try {
    path = realpathSync(path);
  } catch {
    return { ...UNKNOWN_PLATFORM_SETTINGS };
  }
  if (active.has(path)) return { ...UNKNOWN_PLATFORM_SETTINGS };
  active.add(path);
  const settings: PlatformSettings = {};
  try {
    for (const raw of readFileSync(path, 'utf8').split(/\r\n?|\n|\u2028|\u2029/)) {
      const line = raw.replace(/\/\/.*$/, '').trim();
      if (!line) continue;
      const include = line.match(/^#include(\?)?\s+"([^"$]+)"\s*$/);
      if (include) {
        const child = resolve(dirname(path), include[2]!);
        if (!include[1] || existsSync(child)) Object.assign(settings, configurationPlatforms(child, active));
        continue;
      }
      const setting = line.match(/^([A-Za-z_][A-Za-z_0-9]*)(\[[^\]]+\])*\s*=\s*(.*)$/);
      if (!setting || line.endsWith('\\') || /\/\*|\*\//.test(line)) {
        Object.assign(settings, UNKNOWN_PLATFORM_SETTINGS);
        continue;
      }
      const key = PLATFORM_KEYS.find((candidate) => candidate === setting[1]);
      if (key) {
        if (setting[2]) settings.unresolved = true;
        const value = pbxString(setting[3]!);
        settings[key] = value === null || /[$'\\]/.test(value) ? null : value;
      }
    }
    return settings;
  } catch {
    return { ...UNKNOWN_PLATFORM_SETTINGS };
  } finally {
    active.delete(path);
  }
}

function applicationPlatform(
  project: NativeXcodeModel,
  target: ConfigurationOwner,
  configuration: string,
): 'ios' | 'other' | 'unknown' {
  const model = projectGraph(project);
  const settings: PlatformSettings = {};
  for (const owner of [model.root, target]) {
    const config = buildConfigurations(model, owner).find((candidate) => candidate.name === configuration);
    if (!config) continue;
    const base = baseConfigurationPath(project, config);
    if (base !== undefined) Object.assign(settings, base ? configurationPlatforms(base) : UNKNOWN_PLATFORM_SETTINGS);
    for (const [rawKey, value] of Object.entries(config.settings)) {
      const key = pbxString(rawKey)!;
      const name = PLATFORM_KEYS.find((candidate) => key === candidate || key.startsWith(`${candidate}[`));
      if (!name) continue;
      const text = Array.isArray(value) ? pbxReferences(value).join(' ') : pbxString(value);
      if (key !== name) settings.unresolved = true;
      settings[name] = text?.includes('$') ? null : text;
    }
  }
  if (settings.unresolved || Object.values(settings).some((value) => value === null)) return 'unknown';
  const platforms = (settings.SUPPORTED_PLATFORMS || settings.SDKROOT || '').split(/\s+/).filter(Boolean);
  if (
    platforms.some(
      (platform) =>
        !/^(?:iphoneos|iphonesimulator|macosx|appletvos|appletvsimulator|watchos|watchsimulator|xros|xrsimulator|driverkit)(?:[0-9.]+)?$/.test(
          platform,
        ),
    )
  )
    return 'unknown';
  if (platforms.length) return platforms.some((platform) => /^iphone(?:os|simulator)/.test(platform)) ? 'ios' : 'other';
  return settings.IPHONEOS_DEPLOYMENT_TARGET ? 'ios' : 'unknown';
}

function applicationTargets(project: NativeXcodeModel): Target[] {
  const model = projectGraph(project);
  return targets(model).filter(
    (target) =>
      target.isa === 'PBXNativeTarget' &&
      target.productType === 'com.apple.product-type.application' &&
      buildConfigurations(model, target).some(
        (config) => applicationPlatform(project, target, config.name ?? '') !== 'other',
      ),
  );
}

function sharedSchemes(container: string, projects: NativeXcodeModel[]): NativeScheme[] {
  const schemes: NativeScheme[] = [];
  for (const scheme of readSchemes(container)) {
    const reference = scheme.buildable;
    if (!reference || reference.source !== 'launch' || !reference.container?.startsWith('container:')) continue;
    const owner = dirname(dirname(dirname(scheme.path)));
    const base = owner.endsWith('.xcodeproj') ? realpathSync(owner) : owner;
    const referenced = realpathSync(resolve(dirname(base), reference.container.slice('container:'.length)));
    const project = projects.find((candidate) => candidate.path === referenced);
    if (!project || !applicationTargets(project).some((target) => target.id === reference.targetId)) continue;
    schemes.push({
      name: scheme.name,
      path: scheme.path,
      project,
      target: reference.targetId,
      buildScripts: scheme.buildScripts,
    });
  }
  for (const project of projects)
    for (const target of applicationTargets(project)) {
      if (target.name && !schemes.some((scheme) => scheme.project === project && scheme.target === target.id))
        schemes.push({ name: target.name, path: null, project, target: target.id, buildScripts: false });
    }
  return schemes;
}

function containers(root: string): NativeContainer[] {
  const entries = readdirSync(root).toSorted();
  const workspaces = entries.filter((name) => name.endsWith('.xcworkspace'));
  const projects = entries.filter((name) => name.endsWith('.xcodeproj'));
  const result: NativeContainer[] = [];
  const claimed = new Set<string>();
  for (const file of workspaces) {
    const path = join(root, file);
    const references = readWorkspace(path);
    const models = references.projects.flatMap((project) => {
      if (
        !existsSync(project) &&
        existsSync(join(root, 'Podfile')) &&
        project === resolve(root, 'Pods', 'Pods.xcodeproj')
      )
        return [];
      return [readNativeXcodeModel(project)];
    });
    for (const model of models) claimed.add(model.path);
    result.push({ path, projects: models, packages: references.packages, schemes: sharedSchemes(path, models) });
  }
  for (const file of projects) {
    const path = join(root, file);
    if (claimed.has(realpathSync(path))) continue;
    const model = readNativeXcodeModel(path);
    result.push({ path, projects: [model], schemes: sharedSchemes(path, [model]) });
  }
  return result;
}

// @ref LLP 0014#select-the-build-and-its-target -- without a scheme, the one shared scheme named after and running the only .xcodeproj wins
function namedAfterOnlyProject<T extends { candidate: NativeScheme }>(root: string, choices: T[]): T[] {
  if (choices.length < 2) return choices;
  const [project, ...more] = readdirSync(root).filter((name) => name.endsWith('.xcodeproj'));
  if (!project || more.length) return choices;
  const name = basename(project, '.xcodeproj');
  const path = realpathSync(join(root, project));
  const [named, ...others] = choices.filter(({ candidate }) => candidate.name === name);
  return named && !others.length && named.candidate.path !== null && named.candidate.project.path === path
    ? [named]
    : choices;
}

export function selectNativeXcodeProject(root: string, scheme?: string, configuration = 'Debug'): NativeXcodeSelection {
  try {
    let available: NativeContainer[];
    try {
      available = containers(root);
    } catch (error) {
      const xcodeError = asNativeXcodeError(error);
      if (xcodeError) throw xcodeError;
      throw new NativeXcodeError(
        `Could not read native Xcode project: ${(error as Error).message}`,
        'Repair the project/workspace and its referenced files in Xcode, then retry.',
      );
    }
    const choices = available.flatMap((container) => container.schemes.map((candidate) => ({ container, candidate })));
    const matching =
      scheme === undefined
        ? namedAfterOnlyProject(root, choices)
        : choices.filter(({ candidate }) => candidate.name === scheme);
    if (matching.length !== 1)
      throw new NativeXcodeError(
        matching.length
          ? `Native Xcode application selection is ambiguous${scheme ? ` for scheme ${JSON.stringify(scheme)}` : ''}.`
          : `No runnable native iOS application${scheme ? ` with scheme ${JSON.stringify(scheme)}` : ''} was found.`,
        choices.length
          ? `Select one shared application scheme with --scheme or ios.scheme. Candidates: ${choices.map(({ container, candidate }) => `${relative(root, container.path)}: ${candidate.name}`).join(', ')}. Duplicate container/scheme names must be made unambiguous in Xcode.`
          : 'Open the intended project in Xcode and add a shared scheme whose Run action selects an iOS application.',
      );
    const { container, candidate } = matching[0]!;
    const model = projectGraph(candidate.project);
    const target = targets(model).find((entry) => entry.id === candidate.target)!;
    const names = buildConfigurations(model, target).map((config) => config.name);
    if (!names.includes(configuration))
      throw new NativeXcodeError(
        `Configuration ${JSON.stringify(configuration)} does not exist for ${candidate.name}.`,
        `Select --configuration or ios.configuration from: ${names.join(', ')}.`,
      );
    const platform = applicationPlatform(candidate.project, target, configuration);
    if (platform === 'other')
      throw new NativeXcodeError(
        `Configuration ${JSON.stringify(configuration)} does not target iOS for ${candidate.name}.`,
        'Select an iOS application configuration in Xcode.',
      );
    const workspace = container.path.endsWith('.xcworkspace');
    return {
      container: {
        path: container.path,
        dir: dirname(container.path),
        kind: workspace ? 'workspace' : 'project',
        flag: workspace ? '-workspace' : '-project',
        name: basename(container.path, workspace ? '.xcworkspace' : '.xcodeproj'),
      },
      projects: container.projects,
      workspacePackages: container.packages,
      scheme: candidate.name,
      targetId: candidate.target,
      targetName: target.name!,
      targetProject: candidate.project,
      configuration,
      settings: buildSettings(model, target, configuration),
      platform,
      schemePath: candidate.path,
      schemeBuildScripts: candidate.buildScripts,
    };
  } catch (error) {
    const xcodeError = asNativeXcodeError(error);
    if (xcodeError) throw xcodeError;
    throw error;
  }
}

export const nativeXcodeProjectIntegration: ProjectIntegration = {
  id: 'native-xcode',
  inspect(root) {
    if (declaresAppDependency(readPackageJson(root))) return null;
    let entries: string[];
    try {
      entries = readdirSync(root);
    } catch {
      return null;
    }
    let problem: { kind: 'not-an-app' | 'unreadable'; message: string; remedy: string; unsupported?: true } | null =
      null;
    try {
      if (!hasXcodeContainer(root, entries)) return null;
      if (!containers(root).some((container) => container.schemes.length))
        problem = {
          kind: 'not-an-app',
          message: 'This Xcode container has no runnable iOS application.',
          remedy: 'Use an iOS application target and shared Run scheme.',
        };
    } catch (error) {
      const xcodeError = asNativeXcodeError(error);
      if (xcodeError) {
        problem = { kind: 'unreadable', message: xcodeError.message, remedy: xcodeError.remedy };
        if (xcodeError.unsupported) problem.unsupported = true;
      } else {
        problem = {
          kind: 'unreadable',
          message: `Could not read Xcode project inputs: ${(error as Error).message}`,
          remedy: 'Repair the project/workspace and its references in Xcode.',
        };
      }
    }
    return {
      root: 'candidate',
      application: problem === null,
      platforms: () => (problem ? [] : ['ios']),
      validate: (operation) => (operation === 'ios' ? problem : undefined),
      ios: async () => (await import('./native-xcode-ios.ts')).nativeXcodeIosProject(root),
      doctor: async () => (await import('./native-xcode-ios.ts')).nativeXcodeDoctor(root),
    };
  },
};
