import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { nativeAndroidIntegration } from './native-android-discovery.ts';
import {
  appProjectProblem,
  appOwnedRoots,
  declaresAppDependency,
  loadPackageJson,
  detectIsExpo,
  isPackageResolvable,
  readAppConfigText,
  readAppJson,
  readPackageJson,
} from '../workspace/project-files.ts';
import {
  resolveAndroidLayout,
  resolveIosProjectDir,
  settingValueAt,
  webSettings,
  type ResolvedProjectSettings,
} from '../workspace/settings.ts';
import { nativeXcodeProjectIntegration } from './native-xcode-project.ts';
import {
  pluginProjectAt,
  pluginProjectIntegration,
  projectPlugins,
  readProjectPlugins,
  type ProjectPluginEntry,
} from './plugin-projects.ts';

import {
  createProjectRegistry,
  type ProjectIntegration,
  type ProjectPlatform,
  type ProjectRegistry,
} from './project-registry.ts';

interface NativeProjectIntegration {
  platforms(root: string, resolved: ResolvedProjectSettings): ProjectPlatform[];
}

const expo: NativeProjectIntegration = {
  platforms(root) {
    const appJson = readAppJson(root);
    const config = appJson?.expo ?? appJson;
    const text = readAppConfigText(root);
    const explicit = (text ? literalPlatforms(text) : null) ?? config?.platforms;
    if (Array.isArray(explicit))
      return explicit.filter((platform) => platform === 'ios' || platform === 'android' || platform === 'web');
    const pkg = readPackageJson(root);
    const deps = { ...pkg?.dependencies, ...pkg?.devDependencies };
    return [
      'ios',
      'android',
      ...('react-native-web' in deps || isPackageResolvable(root, 'react-native-web') ? (['web'] as const) : []),
    ];
  },
};

const reactNative: NativeProjectIntegration = {
  platforms(root, { context, settings }) {
    if (!declaresAppDependency(readPackageJson(root))) return [];
    const platforms: ProjectPlatform[] = [];
    let ios: string[] = [];
    try {
      ios = readdirSync(resolveIosProjectDir(settings, root).dir);
    } catch {}
    if (ios.some((name) => name.endsWith('.xcodeproj') || name.endsWith('.xcworkspace'))) platforms.push('ios');
    const android = resolveAndroidLayout(settings, root, context.repoRoot ?? root);
    if (
      android.custom
        ? existsSync(android.moduleDir)
        : ['build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts'].some((name) =>
            existsSync(join(android.gradleRoot, name)),
          )
    )
      platforms.push('android');
    return platforms;
  },
};

const reactNativeProject: ProjectIntegration = {
  id: 'react-native',
  inspect(root) {
    const manifest = loadPackageJson(root);
    const problem = appProjectProblem(root, manifest);
    return {
      root: existsSync(join(root, 'package.json')) ? 'explicit' : false,
      application: problem === null,
      ownedRoots: appOwnedRoots(root, manifest.pkg),
      platforms: (resolved) => nativeProjectIntegration(root).platforms(root, resolved),
      validate: (operation) =>
        operation === 'ios' || operation === 'android' || operation === 'dev-server' ? problem : undefined,
      ios: async (settings) => (await import('./react-native-ios.ts')).reactNativeIosProject(root, settings),
      android: async (resolved) =>
        (await import('./react-native-android.ts')).reactNativeAndroidProject(root, resolved),
      doctor: async () => (await import('./react-native-doctor.ts')).reactNativeProjectDoctor(root),
    };
  },
};

const swiftPackage: ProjectIntegration = {
  id: 'swift-package',
  inspect(root) {
    if (!existsSync(join(root, 'Package.swift'))) return null;
    return {
      root: 'explicit',
      application: true,
      platforms: ({ settings }) =>
        settingValueAt(settings, 'macos.product') && settingValueAt(settings, 'macos.infoPlist') ? ['macos'] : [],
      validate: (operation) => (operation === 'macos' ? null : undefined),
      macos: async () => (await import('./swiftpm-macos.ts')).swiftpmMacosProject(root),
      doctor: async () => {
        const { macosToolchain, macosToolchainAsync } = await import('../engine/toolchain.ts');
        return {
          inspect: () => [],
          offloadTargets: ({ options: { host = process.platform, platform, operation } }) =>
            host === 'darwin' && platform === undefined
              ? async () => [{ platform: 'macos', local: operation ? await macosToolchainAsync() : macosToolchain() }]
              : null,
        };
      },
    };
  },
};

const exactApp: ProjectIntegration = {
  id: 'exact',
  inspect(root) {
    if (!existsSync(join(root, 'exact.mjs')) || !existsSync(join(root, 'app.json'))) return null;
    return {
      root: 'explicit',
      application: true,
      platforms: () => ['ios'],
      validate: (operation) => {
        if (operation === 'ios') return null;
        if (operation === 'android')
          return {
            kind: 'not-an-app',
            message: `${root} is an Exact app, and Stim runs Exact apps on iOS simulators only.`,
            remedy:
              "Run stim ios to build and run it on this workspace's simulator; use Exact's own commands for Android.",
          };
        if (operation === 'dev-server')
          return {
            kind: 'not-an-app',
            message: `${root} is an Exact app, which runs without a Metro dev server.`,
            remedy: "Run stim ios to build and launch it on this workspace's simulator.",
          };
        return undefined;
      },
      ios: async () => (await import('./exact-ios.ts')).exactIosProject(root),
      doctor: async () => (await import('./exact-ios.ts')).exactDoctor(),
    };
  },
};

const browserWeb: ProjectIntegration = {
  id: 'browser-web',
  inspect(root) {
    return {
      root: false,
      application: false,
      platforms: ({ settings }) => (webSettings(settings).url !== null ? ['web'] : []),
      validate: (operation) => (operation === 'web' ? null : undefined),
      web: async () => (await import('./browser-web.ts')).browserWebProject(root),
    };
  },
};

const BUNDLED_TYPES: Readonly<Record<string, string>> = {
  'react-native': 'React Native',
  'native-android': 'native Android',
  'swift-package': 'Swift package',
  exact: 'Exact',
  'native-xcode': 'Xcode',
};

function bundledApplication(root: string): string | null {
  for (const integration of projectIntegrations) {
    if (integration === pluginProjects) continue;
    const match = integration.inspect(root);
    if (
      match &&
      (match.application ||
        (['ios', 'android', 'macos', 'dev-server'] as const).some(
          (operation) => match.validate?.(operation)?.kind === 'unreadable',
        ))
    )
      return integration.id === 'react-native' && detectIsExpo(root)
        ? 'Expo'
        : (BUNDLED_TYPES[integration.id] ?? integration.id);
  }
  return null;
}

const pluginProjects = pluginProjectIntegration(() => bundledProjectIds(), bundledApplication);

export const projectIntegrations: readonly ProjectIntegration[] = [
  reactNativeProject,
  nativeAndroidIntegration,
  swiftPackage,
  exactApp,
  pluginProjects,
  browserWeb,
  nativeXcodeProjectIntegration,
];

let bundledIds: ReadonlyMap<string, string> | null = null;

export function bundledProjectIds(): ReadonlyMap<string, string> {
  bundledIds ??= new Map(projectIntegrations.map(({ id }) => [id, 'a project integration Stim bundles']));
  return bundledIds;
}

export function configuredProjectPlugins(): readonly ProjectPluginEntry[] {
  return projectPlugins(bundledProjectIds());
}

export function projectPluginProblems(references: readonly unknown[]): { reference: string; problem: string }[] {
  return readProjectPlugins(references, bundledProjectIds()).flatMap(({ reference, problem }) =>
    problem ? [{ reference, problem }] : [],
  );
}

export function projectPluginAt(root: string): { name: string; package: string } | null {
  const plugin = pluginProjectAt(root, bundledProjectIds());
  return plugin ? { name: plugin.project.name, package: plugin.package } : null;
}
export const projectRegistry: ProjectRegistry = createProjectRegistry(projectIntegrations);

function nativeProjectIntegration(
  root: string,
  isExpo: (root: string) => boolean = detectIsExpo,
): NativeProjectIntegration {
  return isExpo(root) ? expo : reactNative;
}

function literalPlatforms(text: string): string[] | null {
  const tokens =
    text
      .match(
        /\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|[A-Za-z_$][\w$]*|[^\s]/g,
      )
      ?.filter((token) => !token.startsWith('//') && !token.startsWith('/*')) ?? [];
  let open = 0;
  const index = tokens.findIndex((token, i) => {
    if (token === '[') open++;
    else if (token === ']') open--;
    return (
      open === 0 &&
      (token === 'platforms' || token === '"platforms"' || token === "'platforms'") &&
      tokens[i + 1] === ':'
    );
  });
  if (index < 0 || tokens[index + 2] !== '[') return null;
  const platforms: string[] = [];
  let i = index + 3;
  while (tokens[i] !== ']') {
    const value = tokens[i]?.match(/^(['"])([a-z]+)\1$/)?.[2];
    if (value === undefined) return null;
    platforms.push(value);
    i++;
    if (tokens[i] === ',') i++;
    else if (tokens[i] !== ']') return null;
  }
  return tokens[i + 1] === ',' || tokens[i + 1] === '}' ? platforms : null;
}
