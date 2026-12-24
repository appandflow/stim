import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fingerprintNativeInputs, NativeInputError, type NativeInputSnapshot } from './native-inputs.ts';
import { pbxReferences, pbxString, type NativeXcodeModel, type NativeXcodeSelection } from './native-xcode-project.ts';
import { workspaceDerivedData, workspaceOutputDir } from '../workspace/paths.ts';
import { gitQuietAsync } from '../workspace/git.ts';
import { childEnvironment, killOnAbort } from '../workspace/git-read.ts';

export function nativeXcodePackages(root: string): string {
  return join(workspaceOutputDir(root), 'xcode-packages');
}

export function nativeXcodeMetadataDirectories(selection: NativeXcodeSelection): string[] {
  const workspaces = selection.projects.map((project) => join(project.path, 'project.xcworkspace'));
  if (selection.container.kind === 'workspace') workspaces.push(selection.container.path);
  return workspaces.flatMap((workspace) => [
    join(workspace, 'xcshareddata'),
    join(workspace, 'xcshareddata', 'swiftpm'),
    join(workspace, 'xcshareddata', 'swiftpm', 'configuration'),
  ]);
}

export function nativeXcodeHasPackages(selection: NativeXcodeSelection): boolean {
  if (selection.workspacePackages) return true;
  return selection.projects.some((project) =>
    [...project.objects.values()].some(
      (entry) =>
        entry.isa === 'XCRemoteSwiftPackageReference' ||
        entry.isa === 'XCLocalSwiftPackageReference' ||
        entry.isa === 'XCSwiftPackageProductDependency',
    ),
  );
}

export function nativeXcodeSources(
  snapshot: NativeInputSnapshot,
): { type: 'contents'; id: string; contents: string; hash: string; reasons: string[] }[] {
  return snapshot.entries.map((entry) => ({
    type: 'contents',
    id: entry.path,
    contents: '',
    hash: createHash('sha256').update(`${entry.kind}\0${entry.sha256}`).digest('hex'),
    reasons: ['native-xcode'],
  }));
}

const INPUT_SETTINGS = new Set([
  'INFOPLIST_FILE',
  'INFOPLIST_PREFIX_HEADER',
  'CODE_SIGN_ENTITLEMENTS',
  'GCC_PREFIX_HEADER',
  'SWIFT_OBJC_BRIDGING_HEADER',
  'HEADER_SEARCH_PATHS',
  'USER_HEADER_SEARCH_PATHS',
  'MTL_HEADER_SEARCH_PATHS',
  'FRAMEWORK_SEARCH_PATHS',
  'LIBRARY_SEARCH_PATHS',
  'SWIFT_INCLUDE_PATHS',
  'PRODUCT_TYPE_SWIFT_INCLUDE_PATHS',
  'SWIFT_SYSTEM_INCLUDE_PATHS',
  'SYSTEM_FRAMEWORK_SEARCH_PATHS',
  'ADDITIONAL_SDKS',

  'MODULEMAP_FILE',
  'MODULEMAP_PRIVATE_FILE',
  'EXPORTED_SYMBOLS_FILE',
  'UNEXPORTED_SYMBOLS_FILE',
  'ORDER_FILE',
]);

const COMPILER_SETTINGS = new Set(['CC', 'CXX', 'LD', 'SWIFT_EXEC', 'SWIFT_DRIVER_SWIFT_FRONTEND_EXEC']);

function inside(root: string, path: string): boolean {
  const part = relative(root, path);
  return part === '' || (!part.startsWith(`..${sep}`) && part !== '..' && !isAbsolute(part));
}

// git ls-files names an index entry as stored, while readdir returns on-disk names that can differ in
// case (core.ignorecase) or Unicode normalization (macOS NFD vs core.precomposeunicode NFC).
function fold(path: string): string {
  return path.normalize('NFC').toLowerCase();
}

export async function gitVisibility(
  sourceRoot: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<{ admit(path: string): boolean; include(path: string): void } | null> {
  signal?.throwIfAborted();
  if (!existsSync(join(sourceRoot, '.git'))) return null;
  const childEnv = childEnvironment(env);
  const listing = await gitQuietAsync(sourceRoot, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    env: childEnv.env,
    untrimmed: true,
    omitEnv: [...childEnv.omitEnv, 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR'],
    timeoutMs: 120_000,
    onSpawn: killOnAbort(signal),
  });
  signal?.throwIfAborted();
  if (listing === null) return null;
  const listed = new Set<string>();
  const whole = new Set<string>();
  const include = (raw: string) => {
    const path = fold(raw);
    whole.add(path);
    listed.add(path);
    for (let index = path.indexOf('/'); index !== -1; index = path.indexOf('/', index + 1))
      listed.add(path.slice(0, index));
  };
  // git ls-files names an untracked nested repository, such as a linked worktree, as one "dir/" entry.
  for (const entry of listing.split('\0')) if (entry && !entry.endsWith('/')) include(entry);
  const admit = (raw: string) => {
    const path = fold(raw);
    if (listed.has(path)) return true;
    for (let index = path.indexOf('/'); index !== -1; index = path.indexOf('/', index + 1))
      if (whole.has(path.slice(0, index))) return true;
    return false;
  };
  return { admit, include };
}

function hasUnsupportedPlistEscape(raw: string): boolean {
  if (!raw.startsWith('"')) return false;
  for (let i = 1; i < raw.length - 1; i++) {
    if (raw[i] !== '\\') continue;
    const next = raw[i + 1];
    if (next !== undefined && /[0-7Uav']/.test(next)) return true;
    i++;
  }
  return false;
}

function hasUnsupportedValueEscape(value: unknown): boolean {
  if (typeof value === 'string') return hasUnsupportedPlistEscape(value);
  if (Array.isArray(value)) return value.some(hasUnsupportedValueEscape);
  if (value !== null && typeof value === 'object') {
    for (const [key, nested] of Object.entries(value)) {
      if (hasUnsupportedPlistEscape(key) || hasUnsupportedValueEscape(nested)) return true;
    }
  }
  return false;
}

function pbxprojCacheIneligibility(projects: NativeXcodeModel[]): string | null {
  for (const project of projects) {
    for (const [id, entry] of project.objects) {
      if (id.startsWith('"')) return 'The project uses quoted object keys that Stim cannot interpret';
      for (const [key, value] of Object.entries(entry)) {
        if (key.startsWith('"')) return 'The project uses quoted object keys that Stim cannot interpret';
        if (hasUnsupportedValueEscape(value))
          return 'The project contains plist escapes that Stim does not decode the way Xcode does';
      }
    }
  }
  return null;
}

export async function nativeXcodeInputSnapshot(
  root: string,
  selection: NativeXcodeSelection,
  parameters: { sdk: string; architecture: string | null; toolchain: Record<string, string>; optimizations: unknown },
  env: NodeJS.ProcessEnv,
  sourceRoot: string = root,
  signal?: AbortSignal,
): Promise<NativeInputSnapshot | { cacheIneligible: string }> {
  if (selection.projects.some((project) => project.format === 'xcproj'))
    return { cacheIneligible: 'Stim does not resolve the build inputs of a project.xcproj project yet' };
  const pbxIneligible = pbxprojCacheIneligibility(selection.projects);
  if (pbxIneligible) return { cacheIneligible: pbxIneligible };
  if (selection.platform === 'unknown')
    return { cacheIneligible: 'The selected application platform cannot be resolved from its project configuration' };
  const visibility = await gitVisibility(sourceRoot, env, signal);
  const inputs: { name: string; path: string; optional?: boolean; admit?: (path: string) => boolean }[] = [
    { name: 'repository', path: sourceRoot, ...(visibility ? { admit: visibility.admit } : {}) },
  ];
  const excluded = [join(sourceRoot, '.git'), join(root, '.git'), workspaceDerivedData(root)];
  const reasons = new Set<string>();
  const environment: Record<string, string> = {};
  for (const [name, value] of Object.entries(env).toSorted(([a], [b]) => a.localeCompare(b))) {
    if (
      value !== undefined &&
      /^(?:DEVELOPER_DIR|TOOLCHAINS|SDKROOT|CFLAGS|CPPFLAGS|CXXFLAGS|OBJCFLAGS|LDFLAGS|ARCHS|ONLY_ACTIVE_ARCH|SOURCE_DATE_EPOCH|ZERO_AR_DATE|IPHONEOS_DEPLOYMENT_TARGET|MACOSX_DEPLOYMENT_TARGET|DEVELOPMENT_TEAM|XCODE_.*|SWIFT_.*|CLANG_.*|GCC_.*|OTHER_.*FLAGS|CODE_SIGN.*|PROVISIONING_.*)$/.test(
        name,
      )
    )
      environment[name] = value;
  }
  const dependencyRoots = new Map<string, string>();
  const synchronizedRoots: string[] = [];
  const reveal = (path: string, complete = true) => {
    const part = relative(sourceRoot, path).split(sep).join('/');
    if (visibility && part && (complete || !visibility.admit(part))) visibility.include(part);
  };
  const include = (path: string, name: string, complete = true) => {
    if (inside(sourceRoot, path)) reveal(path, complete);
    else dependencyRoots.set(name, path);
  };
  const expand = (value: string, project: NativeXcodeModel): string | null => {
    const known: Record<string, string> = {
      SRCROOT: project.directory,
      PROJECT_DIR: project.directory,
      SOURCE_ROOT: project.directory,
      PROJECT_FILE_PATH: project.path,
      CONFIGURATION: selection.configuration,
      inherited: '',
    };
    let missing = false;
    const result = value.replace(/\$\(([^)]+)\)|\$\{([^}]+)\}/g, (_match, parenthesized: string, braced: string) => {
      const name = parenthesized ?? braced;
      if (known[name] !== undefined) return known[name];
      const supplied = env[name];
      if (supplied !== undefined) {
        environment[name] = supplied;
        return supplied;
      }
      missing = true;
      return '';
    });
    if (missing || result.includes('$')) return null;
    return result;
  };
  const seenConfigs = new Set<string>();
  const xcconfig = (path: string, project: NativeXcodeModel) => {
    if (seenConfigs.has(path)) return;
    seenConfigs.add(path);
    include(path, `configuration:${relative(project.directory, path)}`);
    const source = readFileSync(path, 'utf8');
    for (const raw of source.split(/\r\n?|\n|\u2028|\u2029/)) {
      const line = raw.replace(/\/\/.*$/, '').trim();
      if (!line) continue;
      const match = line.match(/^#include(\?)?\s+"([^"]+)"\s*$/);
      if (match) {
        const name = expand(match[2]!, project);
        if (name === null) reasons.add(`Unresolved xcconfig include in ${path}`);
        else {
          const child = resolve(dirname(path), name);
          if (match[1] && !existsSync(child))
            inputs.push({ name: `optional-config:${relative(root, child)}`, path: child, optional: true });
          else xcconfig(child, project);
        }
      } else {
        const key = line.match(/^([A-Za-z_][A-Za-z_0-9]*)\s*(?:\[[^\]]+\]\s*)*=/)?.[1];
        if (
          !key ||
          line.endsWith('\\') ||
          /\/\*|\*\//.test(line) ||
          /\$\(|\$\{|SEARCH_PATHS|OTHER_.*FLAGS|INFOPLIST_FILE|ENTITLEMENTS|BRIDGING_HEADER/.test(line) ||
          INPUT_SETTINGS.has(key) ||
          COMPILER_SETTINGS.has(key)
        )
          reasons.add(`xcconfig ${relative(root, path)} has build inputs that are not fully resolved`);
      }
    }
  };
  try {
    if (selection.schemeBuildScripts) reasons.add('Xcode scheme execution actions can consume undeclared inputs');
    for (const [projectIndex, project] of selection.projects.entries()) {
      include(project.directory, `referenced-project:${projectIndex}`, false);
      if (inside(sourceRoot, project.path)) reveal(project.path);
      if (Array.isArray(project.project.projectReferences) && project.project.projectReferences.length)
        reasons.add('Referenced Xcode subprojects have no verified dependency input closure');
      excluded.push(join(project.path, 'xcuserdata'), join(project.path, 'project.xcworkspace', 'xcuserdata'));
      const visited = new Set<string>();
      const nodePaths = new Map<string, string>();
      const visit = (id: string, base: string) => {
        if (visited.has(id)) return;
        visited.add(id);
        const entry = project.objects.get(id);
        if (!entry) {
          reasons.add(`Missing Xcode file reference ${id}`);
          return;
        }
        const tree = pbxString(entry.sourceTree) ?? '<group>';
        const raw = pbxString(entry.path) ?? '';
        if (/\.(?:c|cc|cpp|cxx|m|mm|h|hh|hpp|hxx|metal)$/i.test(raw))
          reasons.add('C-family or Metal sources need a verified compiler include dependency graph');
        const value = expand(raw, project);
        if (value === null) {
          reasons.add(`Unresolved source path ${raw}`);
          return;
        }
        let path: string;
        if (tree === '<group>') path = resolve(base, value);
        else if (tree === 'SOURCE_ROOT') path = resolve(project.directory, value);
        else if (tree === '<absolute>' && isAbsolute(value)) path = value;
        else if (tree === 'SDKROOT' || tree === 'DEVELOPER_DIR' || tree === 'BUILT_PRODUCTS_DIR') return;
        else {
          reasons.add(`Unresolved source tree ${tree}`);
          return;
        }
        nodePaths.set(id, path);
        include(path, `reference:${projectIndex}:${id}`, entry.isa !== 'PBXGroup' && raw !== '');
        if (entry.isa === 'PBXFileSystemSynchronizedRootGroup') {
          synchronizedRoots.push(
            inside(sourceRoot, path)
              ? ['repository', relative(sourceRoot, path).split(sep).join('/')].filter(Boolean).join('/')
              : `reference:${projectIndex}:${id}`,
          );
          if (
            Object.values((entry.explicitFileTypes ?? {}) as Record<string, unknown>).some((type) =>
              /^sourcecode\.(?:c|cpp|objective-c|metal)/.test(pbxString(type) ?? ''),
            )
          )
            reasons.add('C-family or Metal sources need a verified compiler include dependency graph');
        }
        if (path.endsWith('.xcconfig')) xcconfig(path, project);
        for (const child of pbxReferences(entry.children)) visit(child, path);
      };
      visit(pbxString(project.project.mainGroup) ?? '', project.directory);
      for (const [id, entry] of project.objects) {
        if (
          /^sourcecode\.(?:c|cpp|objective-c|metal)/.test(
            pbxString(entry.explicitFileType ?? entry.lastKnownFileType) ?? '',
          )
        )
          reasons.add('C-family or Metal sources need a verified compiler include dependency graph');
        if (entry.isa === 'PBXShellScriptBuildPhase' || entry.isa === 'PBXLegacyTarget' || entry.isa === 'PBXBuildRule')
          reasons.add(`Xcode ${entry.isa} ${pbxString(entry.name) ?? id} can consume undeclared inputs`);
        if (entry.isa === 'XCLocalSwiftPackageReference') {
          const name = pbxString(entry.relativePath);
          if (!name) reasons.add('A local Swift package has no readable path');
          else include(resolve(project.directory, name), `local-package:${projectIndex}:${id}`);
        }
        if (entry.isa === 'XCBuildConfiguration') {
          const base = pbxString(entry.baseConfigurationReference);
          if (base) visit(base, project.directory);
          const anchor = pbxString(entry.baseConfigurationReferenceAnchor);
          if (anchor) {
            const anchorPath = nodePaths.get(anchor);
            const relativePath = pbxString(entry.baseConfigurationReferenceRelativePath) ?? '';
            const expanded = expand(relativePath, project);
            if (!anchorPath || expanded === null) reasons.add(`Unresolved Xcode base configuration ${anchor}`);
            else xcconfig(resolve(anchorPath, expanded), project);
          }
          const settings = entry.buildSettings;
          for (const [rawKey, setting] of Object.entries(settings && typeof settings === 'object' ? settings : {})) {
            const key = pbxString(rawKey)!;
            const values = Array.isArray(setting) ? pbxReferences(setting) : [setting];
            for (const [valueIndex, value] of values.entries()) {
              const text = pbxString(value);
              if (!text) continue;
              expand(text, project);
              if (COMPILER_SETTINGS.has(key.split('[')[0]!))
                reasons.add(`Custom compiler setting ${key} needs its own tool identity`);
              if (/^OTHER_.*FLAGS/.test(key) && /-I|-F|-L|\.\.|\//.test(text))
                reasons.add(`Unresolved external compiler flags in ${key}`);
              if (!INPUT_SETTINGS.has(key.split('[')[0]!)) continue;
              const expanded = expand(text, project);
              if (expanded === null || /["*]/.test(expanded) || (key.endsWith('SEARCH_PATHS') && /\s/.test(expanded))) {
                reasons.add(`Unresolved Xcode input setting ${key}`);
              } else
                include(resolve(project.directory, expanded), `setting:${projectIndex}:${id}:${key}:${valueIndex}`);
            }
          }
        }
      }
    }
    excluded.push(join(selection.container.path, 'xcuserdata'));
    if (inside(sourceRoot, selection.container.path)) reveal(selection.container.path);
    for (const name of [
      'CPATH',
      'C_INCLUDE_PATH',
      'CPLUS_INCLUDE_PATH',
      'OBJC_INCLUDE_PATH',
      'OBJCPLUS_INCLUDE_PATH',
      'LIBRARY_PATH',
      'CC',
      'CXX',
      'LD',
      'SWIFT_EXEC',
      'SWIFT_DRIVER_SWIFT_FRONTEND_EXEC',
      'CCC_OVERRIDE_OPTIONS',
      'CLANG_CONFIG_FILE_USER_DIR',
      'CLANG_CONFIG_FILE_SYSTEM_DIR',
    ]) {
      if (env[name]) reasons.add(`Environment ${name} supplies native inputs outside the resolved project`);
    }
    if (env.XCODE_XCCONFIG_FILE)
      xcconfig(resolve(selection.container.dir, env.XCODE_XCCONFIG_FILE), selection.targetProject);
    for (const [name, value] of Object.entries(environment)) {
      if (
        /(?:FLAGS|OTHER_.*FLAGS)$/.test(name) &&
        /(?:[/@]|(?:^|\s)-(?:I|F|L|include|isystem|iquote|iframework|ivfsoverlay|fmodule|fplugin|resource-dir|sdk))/.test(
          value,
        )
      )
        reasons.add(`Environment ${name} supplies compiler inputs outside the resolved project`);
    }
    if (nativeXcodeHasPackages(selection)) {
      reasons.add('Swift package manifests, plugins and transitive local dependencies have no verified input closure');
    }
    if (reasons.size) return { cacheIneligible: [...reasons].join('; ') };
    for (const [name, path] of dependencyRoots) inputs.push({ name, path: realpathSync(path) });
    const snapshot = await fingerprintNativeInputs(inputs, {
      excluded,
      signal,
      ignoredDirectoryMarkers: nativeXcodeMetadataDirectories(selection),
      parameters: {
        recipe: 'native-xcode-v1',
        application: relative(sourceRoot, root),
        container: relative(root, selection.container.path),
        scheme: selection.scheme,
        target: selection.targetId,
        configuration: selection.configuration,
        ...parameters,
        environment,
      },
    });
    if (
      snapshot.entries.some(
        (entry) =>
          synchronizedRoots.some((prefix) => entry.path.startsWith(`${prefix}/`)) &&
          /\.(?:c|cc|cpp|cxx|m|mm|h|hh|hpp|hxx|metal)$/i.test(entry.path),
      )
    )
      return { cacheIneligible: 'C-family or Metal sources need a verified compiler include dependency graph' };
    return snapshot;
  } catch (error) {
    signal?.throwIfAborted();
    return {
      cacheIneligible:
        error instanceof NativeInputError
          ? error.message
          : `Native input closure is unavailable: ${(error as Error).message}`,
    };
  }
}
