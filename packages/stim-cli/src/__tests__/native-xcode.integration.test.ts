import { hostSimulatorArch } from '@stim-cli/core';
import { resolveSettings } from '../workspace/settings.ts';
import * as planPlacement from '../device-host/plan-placement.ts';
import assert from 'node:assert';
import { createStim } from '../api.ts';
import { execFileSync, type ChildProcess } from 'node:child_process';
import { testContext } from './_context.ts';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as xcode from '../engine/xcode.ts';
import * as offload from '../offload/client.ts';
import * as sharedState from '@stim-cli/core/state';
import { buildIosOperation } from '../commands/ios/build.ts';
import { readDoctorReport } from '../commands/doctor.ts';
import { readWorkspaceState, writeWorkspaceState } from '../workspace/workspace-state.ts';
import { projectRegistry } from '../integrations/projects.ts';
import { NativeXcodeError, selectNativeXcodeProject } from '../integrations/native-xcode-project.ts';
import { nativeXcodeHasPackages, nativeXcodeInputSnapshot } from '../integrations/native-xcode-inputs.ts';
import { nativeXcodeDoctor, nativeXcodeIosProject, xcodeToolchain } from '../integrations/native-xcode-ios.ts';
import { IosRecipeRefusal, type IosArtifactContext } from '../integrations/ios-project.ts';
import { getExecutor, setExecutor, resetExecutor } from '../exec.ts';
import { makeExecutor } from './_factories.ts';
import { resolveOptimizations } from '../optimizations.ts';
import { nativeXcodeIdentityContext, writeNativeXcodeProject } from './_native-xcode-project.ts';
import * as worktree from '../workspace/worktree.ts';

function resolvedSettings(root: string) {
  const context = { projectPath: root, gitCommonDir: null, repoRoot: null };
  return { context, settings: resolveSettings(context) };
}

let root: string;
let home: string;
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'stim-native-xcode-')));
  home = mkdtempSync(join(tmpdir(), 'stim-native-xcode-home-'));
  process.env.STIM_HOME = home;
  vi.spyOn(worktree, 'repoRootAsync').mockResolvedValue(root);
});
afterEach(() => {
  resetExecutor();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  delete process.env.STIM_HOME;
});

function write(path: string, source: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, source);
}

function fingerprint() {
  return nativeXcodeInputSnapshot(
    root,
    selectNativeXcodeProject(root),
    {
      sdk: 'iphonesimulator',
      architecture: 'arm64',
      toolchain: { xcode: 'Xcode 26.0 build 17A', sdk: '26.0' },
      optimizations: resolveOptimizations({}, {}).ios,
    },
    process.env,
  );
}

test.skipIf(process.platform === 'win32')('links cannot masquerade as ignored Xcode directory markers', async () => {
  const project = writeNativeXcodeProject(root);
  const workspace = join(project, 'project.xcworkspace');
  mkdirSync(workspace);
  const before = await fingerprint();
  symlinkSync('../xcshareddata', join(workspace, 'xcshareddata'));
  expect(await fingerprint()).not.toEqual(before);
});

function configuredProject(projectBase: string, projectInline = '', targetBase = '', targetInline = '') {
  const project = writeNativeXcodeProject(root);
  const file = join(project, 'project.pbxproj');
  writeFileSync(
    file,
    readFileSync(file, 'utf8')
      .replace(
        'PROJECT = { isa = PBXProject; mainGroup = GROUP; buildConfigurationList = CONFIGURATIONS;',
        'PROJECT = { isa = PBXProject; mainGroup = GROUP; buildConfigurationList = PROJECT_CONFIGURATIONS;',
      )
      .replace('children = ( SOURCE, );', 'children = ( SOURCE, CONFIG_GROUP, );')
      .replaceAll('SDKROOT = iphoneos;', targetInline)
      .replaceAll(
        'isa = XCBuildConfiguration;',
        'isa = XCBuildConfiguration; baseConfigurationReference = TARGET_CONFIG;',
      )
      .replace(
        'objects = {',
        `objects = {
CONFIG_GROUP = { isa = PBXGroup; path = Configs; children = ( PROJECT_CONFIG, TARGET_CONFIG, ); sourceTree = "<group>"; };
PROJECT_CONFIG = { isa = PBXFileReference; path = Project.xcconfig; sourceTree = "<group>"; };
TARGET_CONFIG = { isa = PBXFileReference; path = Target.xcconfig; sourceTree = "<group>"; };
PROJECT_CONFIGURATIONS = { isa = XCConfigurationList; buildConfigurations = ( PROJECT_DEBUG, PROJECT_RELEASE, PROJECT_CUSTOM, ); };
${['Debug', 'Release', 'Staging'].map((name, index) => `${['PROJECT_DEBUG', 'PROJECT_RELEASE', 'PROJECT_CUSTOM'][index]} = { isa = XCBuildConfiguration; name = ${name}; baseConfigurationReference = PROJECT_CONFIG; buildSettings = { ${projectInline} }; };`).join('\n')}`,
      ),
  );
  write(join(root, 'Configs', 'Project.xcconfig'), projectBase);
  write(join(root, 'Configs', 'Target.xcconfig'), targetBase);
  return file;
}

test.each([
  'SDKROOT = "iphoneos"',
  'SUPPORTED_PLATFORMS = iphoneos iphonesimulator',
  'IPHONEOS_DEPLOYMENT_TARGET = 18.0',
])('base xcconfig platform declaration %s admits the native app without executing tools', async (platform) => {
  configuredProject('#include "Shared.xcconfig"\n#include? "Optional.xcconfig"\nSWIFT_VERSION = 5.0\n');
  write(join(root, 'Configs', 'Shared.xcconfig'), `${platform}\n`);
  setExecutor(
    makeExecutor({
      runFile: () => {
        throw new Error('Discovery cannot execute tools');
      },
    }),
  );
  expect(projectRegistry.findProjectRoot(root)).toBe(root);
  expect(
    projectRegistry.detectProject(root, {
      context: { projectPath: root, gitCommonDir: null, repoRoot: null },
      settings: {},
    }).platforms,
  ).toEqual(['ios']);
  for (const configuration of ['Debug', 'Release', 'Staging']) {
    expect(selectNativeXcodeProject(root, undefined, configuration).platform).toBe('ios');
  }
  expect(await fingerprint()).toHaveProperty('hash');
});

test.each([
  'SDKROOT = $(APP_SDK)',
  'SDKROOT[sdk=iphoneos*] = iphoneos\nSDKROOT = macosx',
  '#include "$(CONFIG_DIR)/Base.xcconfig"',
  '',
])(
  'unresolved platform configuration remains a candidate but cannot claim a cache key or plan (%s)',
  async (configuration) => {
    configuredProject(configuration);
    expect(projectRegistry.findProjectRoot(root)).toBe(root);
    expect(selectNativeXcodeProject(root).platform).toBe('unknown');
    expect(await fingerprint()).toMatchObject({ cacheIneligible: expect.stringContaining('application platform') });
    setExecutor(
      makeExecutor({
        runFile: () => 'Tool identity',
        spawn: () => {
          throw new Error('Planning cannot spawn');
        },
      }),
    );
    expect(await nativeXcodeIosProject(root).plan!({}, resolvedSettings(root))).toMatchObject({
      refusal: { code: 'STIM_BAD_ARG', message: expect.stringContaining('application platform') },
    });
  },
);

test.each(['SWIFT_INCLUDE_PATHS', 'CC', 'SWIFT_EXEC', 'ORDER_FILE'])(
  'literal xcconfig %s cannot reuse artifacts without a verified external input closure',
  async (setting) => {
    const external = join(home, 'external', setting === 'SWIFT_INCLUDE_PATHS' ? 'modules' : 'input');
    const input = setting === 'SWIFT_INCLUDE_PATHS' ? join(external, 'External.swiftmodule') : external;
    write(input, 'first external compiler/module bytes');
    configuredProject(`SDKROOT = iphoneos\n${setting} = ${external}\n`, '', '', 'SDKROOT = iphoneos;');
    expect(await fingerprint()).toHaveProperty('cacheIneligible');
    write(input, 'changed external compiler/module bytes');
    expect(await fingerprint()).toHaveProperty('cacheIneligible');
  },
);

test('quoted conditional compiler keys and parser comment metadata cannot bypass tool identity', async () => {
  const project = writeNativeXcodeProject(root);
  const file = join(project, 'project.pbxproj');
  const compiler = join(home, 'external', 'swiftc');
  write(compiler, 'first compiler bytes');
  writeFileSync(
    file,
    readFileSync(file, 'utf8').replace(
      'SDKROOT = iphoneos;',
      `SDKROOT = iphoneos; "SWIFT_EXEC[sdk=iphonesimulator*]" /* compiler override */ = ${JSON.stringify(compiler)};`,
    ),
  );
  expect(await fingerprint()).toMatchObject({ cacheIneligible: expect.stringContaining('Custom compiler setting') });
  write(compiler, 'changed compiler bytes');
  expect(await fingerprint()).toMatchObject({ cacheIneligible: expect.stringContaining('Custom compiler setting') });
});

test('quoted conditional platform keys retain uncertainty instead of claiming an iOS cache identity', async () => {
  const project = writeNativeXcodeProject(root);
  const file = join(project, 'project.pbxproj');
  writeFileSync(
    file,
    readFileSync(file, 'utf8').replace(
      'SDKROOT = iphoneos;',
      'SDKROOT = iphoneos; "SDKROOT[sdk=macosx*]" /* alternate platform */ = macosx;',
    ),
  );
  expect(selectNativeXcodeProject(root).platform).toBe('unknown');
  expect(await fingerprint()).toMatchObject({ cacheIneligible: expect.stringContaining('application platform') });
});

test('Metal includes outside the repository cannot reuse a stale native artifact', async () => {
  const external = join(home, 'shader-headers');
  write(join(external, 'Tone.h'), '#define TONE 1\n');
  const project = writeNativeXcodeProject(root);
  const file = join(project, 'project.pbxproj');
  writeFileSync(
    file,
    readFileSync(file, 'utf8')
      .replace('children = ( SOURCE, );', 'children = ( SOURCE, SHADER, );')
      .replaceAll('SDKROOT = iphoneos;', `SDKROOT = iphoneos; MTL_HEADER_SEARCH_PATHS = ${JSON.stringify(external)};`)
      .replace('name = Native; productType', 'name = Native; buildPhases = ( SOURCES, ); productType')
      .replace(
        'objects = {',
        `objects = {
SHADER = { isa = PBXFileReference; path = Shader.metal; lastKnownFileType = sourcecode.metal; sourceTree = "<group>"; };
SHADER_BUILD = { isa = PBXBuildFile; fileRef = SHADER; };
SOURCES = { isa = PBXSourcesBuildPhase; files = ( SHADER_BUILD, ); };`,
      ),
  );
  write(join(root, 'Shader.metal'), '#include "Tone.h"\nconstant int tone = TONE;\n');
  expect(await fingerprint()).toMatchObject({
    cacheIneligible: expect.stringContaining('compiler include dependency graph'),
  });
  write(join(external, 'Tone.h'), '#define TONE 2\n');
  expect(await fingerprint()).toMatchObject({
    cacheIneligible: expect.stringContaining('compiler include dependency graph'),
  });
});

test('a workspace owns its referenced project instead of competing with it, beside its other file references', () => {
  const project = writeNativeXcodeProject(root);
  write(
    join(root, 'Native.xcworkspace', 'contents.xcworkspacedata'),
    '<Workspace><FileRef location="group:Native.xcodeproj/" /><FileRef location="group:Tests/Native.xctestplan" /><FileRef location="group:Modules" /><FileRef location="developer:Library/Notes.md" /></Workspace>',
  );
  const shared = join(project, 'xcshareddata', 'xcschemes');
  write(join(shared, 'Native Dev.xcscheme'), readFileSync(join(shared, 'Native.xcscheme'), 'utf8'));
  expect(selectNativeXcodeProject(root)).toMatchObject({
    container: { flag: '-workspace', path: join(root, 'Native.xcworkspace') },
    scheme: 'Native',
  });
});

test('a workspace resolves a project-owned scheme relative to the real project path across a symlink', (context) => {
  const realDir = join(root, 'wsreal', 'inner');
  const project = writeNativeXcodeProject(realDir);
  const schemeFile = join(project, 'xcshareddata', 'xcschemes', 'Native.xcscheme');
  writeFileSync(
    schemeFile,
    readFileSync(schemeFile, 'utf8').replace('container:Native.xcodeproj', 'container:../inner/Native.xcodeproj'),
  );
  try {
    symlinkSync(realDir, join(root, 'link'), 'dir');
  } catch (error) {
    if (process.platform === 'win32' && error instanceof Error && 'code' in error && error.code === 'EPERM')
      context.skip();
    throw error;
  }
  write(
    join(root, 'Native.xcworkspace', 'contents.xcworkspacedata'),
    '<Workspace><FileRef location="group:link/Native.xcodeproj" /></Workspace>',
  );
  expect(selectNativeXcodeProject(root)).toMatchObject({
    container: { flag: '-workspace', path: join(root, 'Native.xcworkspace') },
    scheme: 'Native',
    schemePath: expect.stringContaining('Native.xcscheme'),
  });
});

test('a workspace referencing a missing project throws NativeXcodeError with a Stim repair remedy', () => {
  write(
    join(root, 'Native.xcworkspace', 'contents.xcworkspacedata'),
    '<Workspace><FileRef location="group:Missing.xcodeproj" /></Workspace>',
  );
  let thrown: unknown;
  try {
    selectNativeXcodeProject(root);
  } catch (error) {
    thrown = error;
  }
  expect(thrown).toBeInstanceOf(NativeXcodeError);
  expect(thrown).toMatchObject({
    remedy: 'Repair the project/workspace and its referenced files in Xcode, then retry.',
  });
});

test('a pbxproj object with a quoted structural key keeps the build out of the artifact cache', async () => {
  const project = writeNativeXcodeProject(root);
  const pbx = join(project, 'project.pbxproj');
  writeFileSync(
    pbx,
    readFileSync(pbx, 'utf8').replace(
      'objects = {',
      'objects = {\nSCRIPT = { "isa" = PBXShellScriptBuildPhase; shellScript = "date"; };',
    ),
  );
  expect(await fingerprint()).toEqual({
    cacheIneligible: 'The project uses quoted object keys that Stim cannot interpret',
  });
});

test('a pbxproj quoted string with an octal or plist escape keeps the build out of the artifact cache', async () => {
  const project = writeNativeXcodeProject(root);
  const pbx = join(project, 'project.pbxproj');
  write(join(root, 'G\u00e9.swift'), 'struct NativeApp {}\n');
  writeFileSync(pbx, readFileSync(pbx, 'utf8').replace('path = Native.swift;', 'path = "G\\351.swift";'));
  expect(await fingerprint()).toEqual({
    cacheIneligible: 'The project contains plist escapes that Stim does not decode the way Xcode does',
  });
});

test('several application containers require an exact scheme and a missing scheme never guesses', () => {
  writeNativeXcodeProject(root);
  writeNativeXcodeProject(root, 'Another');
  expect(() => selectNativeXcodeProject(root)).toThrow('ambiguous');
  expect(selectNativeXcodeProject(root, 'Another').targetName).toBe('Another');
  expect(() => selectNativeXcodeProject(root, 'Missing')).toThrow('No runnable');
});

test.each([
  ['a scheme named after the only project', ['Native', 'Native Dev', 'Native Staging'], 'Native'],
  ['only the same name in another case', ['native', 'Native Dev'], 'Native Xcode application selection is ambiguous.'],
  [
    'no scheme named after the project',
    ['Native Dev', 'Native Staging'],
    'Native Xcode application selection is ambiguous.',
  ],
])('several shared schemes of one project select %s', (_label, schemes, selected) => {
  const project = writeNativeXcodeProject(root);
  const shared = join(project, 'xcshareddata', 'xcschemes');
  const scheme = readFileSync(join(shared, 'Native.xcscheme'), 'utf8');
  rmSync(join(shared, 'Native.xcscheme'));
  for (const name of schemes) write(join(shared, `${name}.xcscheme`), scheme);
  const selection = () => {
    try {
      return selectNativeXcodeProject(root).scheme;
    } catch (error) {
      return error instanceof Error ? error.message : error;
    }
  };
  expect(selection()).toBe(selected);
  expect(selectNativeXcodeProject(root, 'Native Dev').scheme).toBe('Native Dev');
});

test('a target automatic scheme named after the project does not win over shared schemes', () => {
  const project = writeNativeXcodeProject(root);
  const pbxproj = join(project, 'project.pbxproj');
  write(
    pbxproj,
    readFileSync(pbxproj, 'utf8')
      .replace('targets = ( APP, );', 'targets = ( APP, OTHER, );')
      .replace(
        'CONFIGURATIONS = {',
        'OTHER = { isa = PBXNativeTarget; name = Other; productType = "com.apple.product-type.application"; buildConfigurationList = CONFIGURATIONS; };\nCONFIGURATIONS = {',
      ),
  );
  const shared = join(project, 'xcshareddata', 'xcschemes');
  const scheme = readFileSync(join(shared, 'Native.xcscheme'), 'utf8').replace('"APP"', '"OTHER"');
  rmSync(join(shared, 'Native.xcscheme'));
  for (const name of ['Other', 'Other Dev']) write(join(shared, `${name}.xcscheme`), scheme);
  expect(() => selectNativeXcodeProject(root)).toThrow('ambiguous');
  expect(selectNativeXcodeProject(root, 'Native').schemePath).toBeNull();
});

test('a scheme named after the project that runs another project does not win', () => {
  const project = writeNativeXcodeProject(root);
  const shared = join(project, 'xcshareddata', 'xcschemes');
  const scheme = readFileSync(join(shared, 'Native.xcscheme'), 'utf8');
  rmSync(join(shared, 'Native.xcscheme'));
  for (const name of ['Native Dev', 'Native Staging']) write(join(shared, `${name}.xcscheme`), scheme);
  const preview = writeNativeXcodeProject(join(root, 'Preview'), 'Preview');
  const previewSchemes = join(preview, 'xcshareddata', 'xcschemes');
  write(join(previewSchemes, 'Native.xcscheme'), readFileSync(join(previewSchemes, 'Preview.xcscheme'), 'utf8'));
  rmSync(join(previewSchemes, 'Preview.xcscheme'));
  write(
    join(root, 'Preview.xcworkspace', 'contents.xcworkspacedata'),
    '<Workspace><FileRef location="group:Preview/Preview.xcodeproj" /></Workspace>',
  );
  expect(() => selectNativeXcodeProject(root)).toThrow('ambiguous');
});

function jsonProject(document = ''): string {
  const project = writeNativeXcodeProject(root);
  rmSync(join(project, 'project.pbxproj'));
  write(
    join(project, 'project.xcproj'),
    document ||
      `{
  // Xcode writes JSON5: comments and trailing commas.
  "default-configuration": "Debug",
  "configurations": [
    "Debug",
    { "name": "Release", "file": "Configs/Release.xcconfig" },
  ],
  "localizations": { "development": "en" },
  "packages": [
    { "kind": "remote", "repository": "https://example.com/package", "version": { "version": "1.0.0" } },
  ],
  "files": [
    { "path": "Native.swift" },
    { "kind": "group", "path": "Configs", "children": [ { "path": "Release.xcconfig" }, ] },
  ],
  "targets": [
    {
      "name": "Native",
      "id": "APP",
      "product-type": "application",
      "build-settings": {
        "PRODUCT_BUNDLE_IDENTIFIER": "org.example.Native",
        "SWIFT_VERSION[config=Debug]": "5.0",
        "SWIFT_VERSION": "6.0",
        "SWIFT_COMPILATION_MODE[config=Deb*]": "singlefile",
        "SWIFT_COMPILATION_MODE[config=Debug]": "wholemodule",
        "SWIFT_OPTIMIZATION_LEVEL[config=Debug]": "-Onone",
        "SWIFT_OPTIMIZATION_LEVEL[config=Release]": "-O", /* per configuration */
      },
    },
    { "name": "Kit", "id": "KIT", "product-type": "framework" },
  ],
  "build-settings": { "SDKROOT[config=Debug]": "iphoneos", },
}
`,
  );
  write(join(root, 'Configs', 'Release.xcconfig'), 'SDKROOT = macosx\n');
  return project;
}

test('a project.xcproj project selects its scheme, configurations, settings, xcconfig and packages', async () => {
  jsonProject();
  expect(projectRegistry.projectProblem(root, 'ios')).toBeNull();
  const selection = selectNativeXcodeProject(root);
  expect(selection).toMatchObject({ scheme: 'Native', targetId: 'APP', targetName: 'Native', platform: 'ios' });
  expect(selection.settings).toMatchObject({
    SDKROOT: 'iphoneos',
    SWIFT_OPTIMIZATION_LEVEL: '-Onone',
    SWIFT_VERSION: '6.0',
    SWIFT_COMPILATION_MODE: 'singlefile',
  });
  expect(nativeXcodeHasPackages(selection)).toBe(true);
  expect(() => selectNativeXcodeProject(root, undefined, 'Release')).toThrow('does not target iOS');
  expect(await fingerprint()).toMatchObject({ cacheIneligible: expect.stringContaining('project.xcproj') });
});

test('a project.xcproj target linking a Swift package product through package-product-members without a packages array is detected as using packages', () => {
  jsonProject(`{
  "default-configuration": "Debug",
  "configurations": ["Debug"],
  "files": [{ "path": "Native.swift" }],
  "targets": [
    {
      "name": "Native",
      "id": "APP",
      "product-type": "application",
      "package-product-members": [
        { "product": { "product-name": "ExampleKit", "package": "example-kit" } }
      ],
      "build-settings": { "SDKROOT": "iphoneos" }
    }
  ]
}
`);
  const selection = selectNativeXcodeProject(root);
  expect(nativeXcodeHasPackages(selection)).toBe(true);
});

test('anchored base configurations in synchronized folders resolve platform settings in project.xcproj and project.pbxproj', async () => {
  jsonProject(`{
  "default-configuration": "Debug",
  "configurations": [
    { "name": "Debug", "file": { "anchor": "Configs", "relative-path": "Debug.xcconfig" } },
    { "name": "Release", "file": { "anchor": "Configs", "relative-path": "Release.xcconfig" } }
  ],
  "files": [
    { "path": "Native.swift" },
    { "kind": "folder", "path": "Configs" }
  ],
  "targets": [
    { "name": "Native", "id": "APP", "product-type": "application" }
  ]
}
`);
  write(join(root, 'Configs', 'Debug.xcconfig'), 'SDKROOT = iphoneos\n');
  write(join(root, 'Configs', 'Release.xcconfig'), 'SDKROOT = macosx\n');
  expect(selectNativeXcodeProject(root, undefined, 'Debug').platform).toBe('ios');
  expect(() => selectNativeXcodeProject(root, undefined, 'Release')).toThrow('does not target iOS');

  rmSync(join(root, 'Native.xcodeproj'), { recursive: true, force: true });
  const project = writeNativeXcodeProject(root);
  const pbx = join(project, 'project.pbxproj');
  writeFileSync(
    pbx,
    readFileSync(pbx, 'utf8')
      .replace('children = ( SOURCE, );', 'children = ( SOURCE, SYNC_CONFIGS, );')
      .replace(
        'objects = {',
        'objects = {\nSYNC_CONFIGS = { isa = PBXFileSystemSynchronizedRootGroup; path = Configs; sourceTree = "<group>"; };',
      )
      .replace(
        'DEBUG = { isa = XCBuildConfiguration; name = Debug; buildSettings = { SDKROOT = iphoneos; PRODUCT_BUNDLE_IDENTIFIER = org.example.Native; }; };',
        'DEBUG = { isa = XCBuildConfiguration; name = Debug; baseConfigurationReferenceAnchor = SYNC_CONFIGS; baseConfigurationReferenceRelativePath = Debug.xcconfig; buildSettings = { PRODUCT_BUNDLE_IDENTIFIER = org.example.Native; }; };',
      )
      .replace(
        'RELEASE = { isa = XCBuildConfiguration; name = Release; buildSettings = { SDKROOT = iphoneos; PRODUCT_BUNDLE_IDENTIFIER = org.example.Native; }; };',
        'RELEASE = { isa = XCBuildConfiguration; name = Release; baseConfigurationReferenceAnchor = SYNC_CONFIGS; baseConfigurationReferenceRelativePath = Release.xcconfig; buildSettings = { PRODUCT_BUNDLE_IDENTIFIER = org.example.Native; }; };',
      ),
  );
  expect(selectNativeXcodeProject(root, undefined, 'Debug').platform).toBe('ios');
  expect(() => selectNativeXcodeProject(root, undefined, 'Release')).toThrow('does not target iOS');
  write(join(root, 'Configs', 'Debug.xcconfig'), 'SDKROOT = iphoneos\nCC = /external/clang\n');
  expect(await fingerprint()).toMatchObject({ cacheIneligible: expect.stringContaining('Debug.xcconfig') });
});

test('a build-only scheme without a launch runnable does not become a runnable application scheme', () => {
  const project = writeNativeXcodeProject(root);
  write(
    join(project, 'xcshareddata', 'xcschemes', 'BuildOnly.xcscheme'),
    `<?xml version="1.0" encoding="UTF-8"?>
<Scheme version="1.7"><BuildAction><BuildActionEntries><BuildActionEntry><BuildableReference BlueprintIdentifier="APP" ReferencedContainer="container:Native.xcodeproj" /></BuildActionEntry></BuildActionEntries></BuildAction><LaunchAction buildConfiguration="Debug" /></Scheme>\n`,
  );
  expect(selectNativeXcodeProject(root).scheme).toBe('Native');
  expect(() => selectNativeXcodeProject(root, 'BuildOnly')).toThrow('No runnable');
});

test('a RemoteRunnable scheme does not become a runnable application scheme', () => {
  const project = writeNativeXcodeProject(root);
  const shared = join(project, 'xcshareddata', 'xcschemes');
  const appScheme = readFileSync(join(shared, 'Native.xcscheme'), 'utf8');
  rmSync(join(shared, 'Native.xcscheme'));
  write(join(shared, 'App.xcscheme'), appScheme);
  write(
    join(shared, 'Remote.xcscheme'),
    `<?xml version="1.0" encoding="UTF-8"?>
<Scheme version="1.7"><LaunchAction buildConfiguration="Debug"><RemoteRunnable><BuildableReference BlueprintIdentifier="APP" ReferencedContainer="container:Native.xcodeproj" /></RemoteRunnable></LaunchAction></Scheme>\n`,
  );
  expect(selectNativeXcodeProject(root).scheme).toBe('App');
  expect(() => selectNativeXcodeProject(root, 'Remote')).toThrow('No runnable');
});

test.each([
  {
    label: 'both project files',
    setup: () => (jsonProject(), writeNativeXcodeProject(root)),
    message: 'holds both project.pbxproj and project.xcproj',
    remedy: /remove the obsolete file/,
    unsupported: false,
  },
  {
    label: 'an unparseable project.xcproj',
    setup: () => jsonProject('{ "files": [ }'),
    message: 'Cannot parse Native.xcodeproj/project.xcproj',
    remedy: /save it/,
    unsupported: false,
  },
  {
    label: 'an unknown required capability',
    setup: () => jsonProject('{ "required-capabilities": ["glow in the dark files"], "files": [] }'),
    message: 'requires glow in the dark files',
    remedy: /cannot read this project format/,
    unsupported: true,
  },
])('$label refuses with its remedy, and only an unsupported format is not a doctor fix', async (row) => {
  row.setup();
  const problem = projectRegistry.projectProblem(root, 'ios');
  expect(problem).toMatchObject({ kind: 'unreadable', message: expect.stringContaining(row.message) });
  expect(problem?.remedy).toMatch(row.remedy);
  const report = await readDoctorReport(testContext({ projectRoot: root }), 'ios', '0.0.0');
  expect(report.findings).toContainEqual(
    expect.objectContaining({ level: row.unsupported ? 'note' : 'cost', title: 'The project could not be read' }),
  );
});

test('macOS applications and libraries do not become runnable iOS projects', () => {
  writeNativeXcodeProject(root, 'Desktop', 'macosx');
  writeNativeXcodeProject(root, 'Library', 'iphoneos', 'framework');
  expect(projectRegistry.projectProblem(root, 'ios')?.kind).toBe('not-an-app');
  expect(
    projectRegistry.detectProject(root, {
      context: { projectPath: root, gitCommonDir: null, repoRoot: null },
      settings: {},
    }).platforms,
  ).toEqual([]);
});

test.each(['m', 'metal'])(
  'synchronized source groups inventory their files and refuse unresolved %s includes',
  async (extension) => {
    const project = writeNativeXcodeProject(root);
    const pbx = join(project, 'project.pbxproj');
    writeFileSync(
      pbx,
      readFileSync(pbx, 'utf8').replace(
        'GROUP = { isa = PBXGroup; children = ( SOURCE, ); sourceTree = "<group>"; };',
        'GROUP = { isa = PBXFileSystemSynchronizedRootGroup; path = Sources; sourceTree = "<group>"; };',
      ),
    );
    write(join(root, 'Sources', 'App.swift'), 'struct NativeApp {}');
    const before = await fingerprint();
    expect(before).not.toHaveProperty('cacheIneligible');
    write(join(root, 'Sources', 'App.swift'), 'struct UpdatedApp {}');
    expect(await fingerprint()).not.toEqual(before);
    write(join(root, 'Sources', `Native.${extension}`), '#include "/external/input.h"\n');
    expect(await fingerprint()).toMatchObject({
      cacheIneligible: expect.stringContaining('compiler include dependency graph'),
    });
  },
);

test('scheme execution actions cannot be skipped by an artifact cache hit', async () => {
  const project = writeNativeXcodeProject(root);
  const scheme = join(project, 'xcshareddata', 'xcschemes', 'Native.xcscheme');
  writeFileSync(
    scheme,
    readFileSync(scheme, 'utf8').replace(
      '</Scheme>',
      '<BuildAction><PreActions><ExecutionAction ActionType="Xcode.IDEStandardExecutionActionsCore.ExecutionActionType.ShellScriptAction"><ActionContent scriptText="date > generated.swift" /></ExecutionAction></PreActions></BuildAction></Scheme>',
    ),
  );
  expect(await fingerprint()).toMatchObject({ cacheIneligible: expect.stringContaining('scheme execution actions') });
});

test('relocation, shell location and task metadata preserve warm identities while compiler environment changes do not', async () => {
  writeNativeXcodeProject(root);
  const before = await fingerprint();
  expect(before).not.toHaveProperty('cacheIneligible');
  for (const name of ['PWD', 'OLDPWD', 'TMPDIR', 'SHLVL', '_', 'STIM_QA_TASK_ID', 'LANG', 'LC_ALL'])
    vi.stubEnv(name, `changed-${name}`);
  expect(await fingerprint()).toEqual(before);
  const relocated = join(realpathSync(home), 'relocated');
  cpSync(root, relocated, { recursive: true });
  expect(
    await nativeXcodeInputSnapshot(
      relocated,
      selectNativeXcodeProject(relocated),
      {
        sdk: 'iphonesimulator',
        architecture: 'arm64',
        toolchain: { xcode: 'Xcode 26.0 build 17A', sdk: '26.0' },
        optimizations: resolveOptimizations({}, {}).ios,
      },
      process.env,
    ),
  ).toEqual(before);
  vi.stubEnv('CFLAGS', '-DNATIVE_FEATURE=1');
  expect(await fingerprint()).not.toEqual(before);
  vi.stubEnv('CFLAGS', '-include external.h');
  expect(await fingerprint()).toMatchObject({ cacheIneligible: expect.stringContaining('CFLAGS') });
  vi.stubEnv('CFLAGS', '');
  vi.stubEnv('CPATH', '/unresolved/external/headers');
  expect(await fingerprint()).toMatchObject({ cacheIneligible: expect.stringContaining('CPATH') });
});

test('local Swift packages do not get a partial key that omits their transitive dependencies', async () => {
  const project = writeNativeXcodeProject(root);
  const pbx = join(project, 'project.pbxproj');
  writeFileSync(
    pbx,
    readFileSync(pbx, 'utf8').replace(
      'objects = {',
      'objects = {\nPACKAGE = { isa = XCLocalSwiftPackageReference; relativePath = Packages/Local; };',
    ),
  );
  write(join(root, 'Packages', 'Local', 'Package.swift'), 'import PackageDescription\n');
  expect(await fingerprint()).toMatchObject({
    cacheIneligible: expect.stringContaining('transitive local dependencies'),
  });
});

test('a local Swift package referenced only by the workspace also keeps the build out of the artifact cache', async () => {
  writeNativeXcodeProject(root);
  write(
    join(root, 'Native.xcworkspace', 'contents.xcworkspacedata'),
    '<Workspace><FileRef location="group:Native.xcodeproj" /><FileRef location="group:Packages/Local" /></Workspace>',
  );
  write(join(root, 'Packages', 'Local', 'Package.swift'), 'import PackageDescription\n');
  expect(await fingerprint()).toMatchObject({
    cacheIneligible: expect.stringContaining('transitive local dependencies'),
  });
});

test('native planning refuses unresolved source closure without dependency preparation or builds', async () => {
  const project = writeNativeXcodeProject(root);
  const pbx = join(project, 'project.pbxproj');
  writeFileSync(
    pbx,
    readFileSync(pbx, 'utf8').replace(
      'objects = {',
      'objects = {\nSCRIPT = { isa = PBXShellScriptBuildPhase; shellScript = "date"; };',
    ),
  );
  const commands: string[][] = [];
  setExecutor(
    makeExecutor({
      runFile(file, args = []) {
        commands.push([file, ...args]);
        return 'Tool identity';
      },
      spawn() {
        throw new Error('Planning must not spawn dependency preparation or compilation');
      },
    }),
  );
  const plan = await nativeXcodeIosProject(root).plan!({}, resolvedSettings(root));
  expect(plan).toMatchObject({
    refusal: { code: 'STIM_BAD_ARG', message: expect.stringContaining('undeclared inputs') },
  });
  expect(commands.some((command) => command.includes('-resolvePackageDependencies') || command.includes('build'))).toBe(
    false,
  );
});

test('stim ios, build and plan APIs and --plan share one native artifact key for the same project', async () => {
  writeNativeXcodeProject(root);
  vi.stubEnv('STIM_BUILD_CACHE', join(home, 'cache'));
  setExecutor(
    makeExecutor({
      runFile: (file) => {
        if (file === 'git') throw new Error('Fixture is not a Git checkout.');
        return 'Xcode 26.0 build 17A';
      },
    }),
  );
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const host = process.arch === 'arm64' ? 'arm64' : 'x86_64';
  const identity = async (arch: 'arm64' | 'x86_64' | null) => {
    const recipe = nativeXcodeIosProject(root).artifact({
      root,
      configuration: 'Debug',
      target: { udid: null, destination: null, sdk: 'iphonesimulator', arch, keyArch: host },
      optimizations: resolveOptimizations({}, {}).ios,
    } as unknown as IosArtifactContext);
    return recipe.identity();
  };
  const run = await identity(null);
  assert('key' in run);
  expect(await identity(host)).toEqual(run);
  expect(await nativeXcodeIosProject(root).plan!({}, resolvedSettings(root))).toMatchObject({
    cacheKey: run.key,
  });
  expect(await createStim({ projectRoot: root, home }).plan({ platform: 'ios', slot: 'preview' })).toMatchObject({
    platform: 'ios',
    slot: 'preview',
    cacheKey: run.key,
  });
});

test.each(['flag', 'setting'])('a remote backend from the %s refuses the plan and names its source', async (origin) => {
  writeNativeXcodeProject(root);
  write(join(root, '.stim.json'), JSON.stringify({ ios: { remote: 'proxy' } }));
  setExecutor(makeExecutor({ runFile: () => 'Xcode 26.0 build 17A' }));
  const plan = nativeXcodeIosProject(root).plan;
  if (!plan) throw new Error('The native Xcode fixture has no plan.');
  const refused = await plan(origin === 'flag' ? { remote: 'proxy', slot: 'qa' } : {}, resolvedSettings(root));
  expect(refused).toMatchObject({
    refusal: {
      code: 'STIM_BAD_ARG',
      message: expect.stringContaining(origin === 'flag' ? 'which --remote asks for' : 'which ios.remote asks for'),
      remedy: expect.stringContaining('--remote local'),
    },
  });
  expect('refusal' in refused ? refused.refusal?.message : undefined).toContain('do not support proxy');
  expect('refusal' in refused ? refused.refusal?.remedy : undefined).not.toContain('Run `stim ios`');
  expect(await plan({ remote: 'local' }, resolvedSettings(root))).not.toHaveProperty('refusal');
});

test('ios.scheme selects the scheme for native planning and the native doctor', async () => {
  writeNativeXcodeProject(root);
  write(join(root, '.stim.json'), JSON.stringify({ ios: { scheme: 'Missing' } }));
  setExecutor(makeExecutor({ runFile: () => 'Xcode 26.0 build 17A' }));
  expect(await nativeXcodeIosProject(root).plan!({}, resolvedSettings(root))).toMatchObject({
    refusal: { message: expect.stringContaining('"Missing"') },
  });
  const findings = nativeXcodeDoctor(root).inspect({
    options: {},
    settings: { ios: { scheme: 'Missing' } },
  } as unknown as Parameters<ReturnType<typeof nativeXcodeDoctor>['inspect']>[0]);
  expect(findings).toMatchObject([{ title: 'Native Xcode selection', detail: expect.stringContaining('"Missing"') }]);
});

test('a native project removed after recipe selection refuses instead of escaping as an unexpected error', async () => {
  const project = writeNativeXcodeProject(root);
  setExecutor(makeExecutor({ runFile: () => 'Xcode 26.0 build 17A' }));
  const recipe = nativeXcodeIosProject(root).artifact({
    root,
    configuration: 'Debug',
    target: { udid: null, destination: null, sdk: 'iphonesimulator', arch: null, keyArch: null },
    optimizations: resolveOptimizations({}, {}).ios,
  } as unknown as IosArtifactContext);
  rmSync(project, { recursive: true });
  await expect(recipe.identity()).rejects.toBeInstanceOf(IosRecipeRefusal);
});

test('the registered native iOS provider builds Release without a device and reuses its complete source identity', async () => {
  const project = writeNativeXcodeProject(root);
  mkdirSync(join(project, 'project.xcworkspace'));
  write(join(root, 'settings.gradle.kts'), 'include(":mobile")');
  write(join(root, 'gradlew'), '');
  write(join(root, '.stim.json'), JSON.stringify({ optimizations: { releaseBundleSwap: false } }));
  vi.stubEnv('STIM_BUILD_CACHE', join(home, 'cache'));
  setExecutor(
    makeExecutor({
      runFile(file, args = []) {
        if (args.includes('simctl')) throw new Error('A local artifact build must not inspect simulator runtimes');
        if (file === 'cp') cpSync(args.at(-2)!, args.at(-1)!, { recursive: true });
        return 'Xcode 26.0 build 17A';
      },
    }),
  );
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const compiled = join(home, 'derived', 'Native.app');
  const compile = vi.spyOn(xcode, 'buildXcode').mockImplementation(async (options) => {
    expect(options.udid).toBeNull();
    expect(options.destination).toBe('generic/platform=iOS Simulator');
    expect(options.configuration).toBe('Release');
    mkdirSync(join(project, 'project.xcworkspace', 'xcshareddata', 'swiftpm', 'configuration'), { recursive: true });
    write(join(compiled, 'Native'), readFileSync(join(root, 'Native.swift'), 'utf8'));
    write(
      join(compiled, 'Info.plist'),
      '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>org.example.Native</string></dict></plist>',
    );
    return {
      ok: true,
      appPath: compiled,
      bundleId: 'org.example.Native',
      scheme: 'Native',
      project: { dir: root, path: join(root, 'Native.xcodeproj'), kind: 'project', flag: '-project', name: 'Native' },
      derivedDataPath: join(home, 'derived'),
      productsDir: join(home, 'derived'),
      durationMs: 1,
      transcriptLines: 1,
      compilationCache: xcode.COMPILATION_CACHE_NOT_RUN,
    };
  });
  const existing = { udid: 'existing-device', devicePlacement: { machine: 'paired-host' } };
  writeWorkspaceState(root, { ios: existing });
  const options = { configuration: 'Release', arch: 'arm64', remoteBuild: 'local' } as const;
  const cold = await buildIosOperation(testContext(), root, options);
  expect(cold.cacheKey).not.toBeNull();
  const bytes = readFileSync(join(cold.appPath, 'Native'), 'utf8');
  const warm = await buildIosOperation(testContext(), root, options);
  expect(warm).toMatchObject({ cacheHit: 'local', cacheSkipped: false, cacheKey: cold.cacheKey });
  expect(compile).toHaveBeenCalledTimes(1);
  expect(readFileSync(join(warm.appPath, 'Native'), 'utf8')).toBe(bytes);
  write(join(root, 'Native.swift'), 'struct EditedApp {}');
  const plan = nativeXcodeIosProject(root).plan;
  if (!plan) throw new Error('The native Xcode fixture has no plan.');
  const preview = await plan({ configuration: 'Release' }, resolvedSettings(root));
  expect(preview).toMatchObject({ cacheHit: false });
  expect('cacheKey' in preview && preview.cacheKey).not.toBe(cold.cacheKey);
  const edited = await buildIosOperation(testContext(), root, options);
  expect(edited.cacheKey).not.toBe(cold.cacheKey);
  expect(compile).toHaveBeenCalledTimes(2);
  rmSync(join(home, 'derived'), { recursive: true });
  expect(existsSync(cold.appPath)).toBe(false);
  expect(readFileSync(join(edited.appPath, 'Native'), 'utf8')).toBe('struct EditedApp {}');
  expect(readWorkspaceState(root)?.ios).toEqual(existing);
  expect(readWorkspaceState(root)).not.toHaveProperty('supervisor');
});

test('native run and worker build-only recipes share the selected architecture identity', async () => {
  writeNativeXcodeProject(root);
  setExecutor(makeExecutor({ runFile: () => 'Xcode 26.0 build 17A' }));
  const unused = () => {
    throw new Error('Identity must not prepare or compile');
  };
  const context: IosArtifactContext = {
    root,
    logFile: join(home, 'build.ndjson'),
    configuration: 'Debug',
    target: {
      udid: 'owned-device',
      destination: null,
      sdk: 'iphonesimulator',
      arch: null,
      keyArch: 'arm64',
      offloadRuntime: () => 'iOS-26-0',
      offloadRefusal: null,
    },
    device: null,
    optimizations: resolveOptimizations({}, {}).ios,
    cache: { read: true, write: true, remote: true },
    phase: unused,
    note: unused,
    logWriter: unused,
    estimates: unused,
    step: unused,
    setPodsMs: unused,
  };
  const project = nativeXcodeIosProject(root);
  const run = project.artifact(context);
  const worker = project.artifact({
    ...context,
    target: { ...context.target, udid: null, destination: 'generic/platform=iOS Simulator', arch: 'arm64' },
  });
  const identity = await run.identity();
  expect(identity).not.toHaveProperty('cacheIneligible');
  expect(await worker.identity()).toEqual(identity);
  expect(run.offload!.request('iOS-26-0').native).toMatchObject({ arch: 'arm64' });
  const other = project.artifact({ ...context, target: { ...context.target, keyArch: 'x86_64' } });
  expect(await other.identity()).not.toEqual(identity);
});

test('an ignored native input keeps placement here instead of failing during the source transfer', async () => {
  const real = getExecutor();
  real.runFile('git', ['init', '--quiet', root], { timeoutMs: 60_000 });
  writeNativeXcodeProject(root);
  write(join(root, '.gitignore'), 'Native.swift\n');
  setExecutor(
    makeExecutor({
      runFile: (file, args, options) => (file === 'git' ? real.runFile(file, args, options) : 'Xcode'),
      runFileAsync: (file, args, options) =>
        file === 'git' ? real.runFileAsync(file, args, options) : Promise.resolve('Xcode'),
    }),
  );
  const unused = () => {
    throw new Error('Placement must not prepare or compile');
  };
  const recipe = nativeXcodeIosProject(root).artifact({
    root,
    logFile: join(home, 'build.ndjson'),
    configuration: 'Debug',
    target: {
      udid: 'owned-device',
      destination: null,
      sdk: 'iphonesimulator',
      arch: null,
      keyArch: 'arm64',
      offloadRuntime: () => 'iOS-26-0',
      offloadRefusal: null,
    },
    device: null,
    optimizations: resolveOptimizations({}, {}).ios,
    cache: { read: true, write: true, remote: true },
    phase: unused,
    note: unused,
    logWriter: unused,
    estimates: unused,
    step: unused,
    setPodsMs: unused,
  });
  expect(await recipe.identity()).not.toHaveProperty('cacheIneligible');
  expect((await recipe.offload!.context()).unsupported).toContain('Native.swift');
  rmSync(join(root, '.gitignore'));
  expect(await recipe.identity()).not.toHaveProperty('cacheIneligible');
  expect(await recipe.offload!.context()).toEqual({ runtime: 'iOS-26-0', unsupported: null });
});

test.each(['identity', 'validate', 'api-plan'] as const)(
  'cancelling native %s stops its pending tool and preserves the cancellation reason',
  async (method) => {
    writeNativeXcodeProject(root);
    const controller = new AbortController();
    const reason = new Error('cancel native toolchain probe');
    const executor = getExecutor();
    const recipe = nativeXcodeIosProject(root).artifact(
      nativeXcodeIdentityContext(root, testContext({ signal: controller.signal, cwd: root })),
    );
    if (method === 'validate') {
      setExecutor(makeExecutor({ runFileAsync: async () => 'Tool identity' }));
      await recipe.identity();
    }
    const children: ChildProcess[] = [];
    setExecutor(
      makeExecutor({
        runFileAsync: (file, _args, options) => {
          if (file === 'git') return Promise.reject(new Error('Fixture is not a Git checkout.'));
          return executor.runFileAsync(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], {
            ...options,
            onSpawn(spawned) {
              children.push(spawned);
              options.onSpawn?.(spawned);
              if (children.length === 5) setTimeout(() => controller.abort(reason), 10);
            },
          });
        },
      }),
    );
    const operation =
      method === 'api-plan'
        ? createStim({ projectRoot: root, home }).plan({ platform: 'ios', signal: controller.signal })
        : recipe[method]();
    const failure = await operation.then(
      () => null,
      (error: unknown) => error,
    );
    const actual = method === 'api-plan' && failure instanceof Error && 'code' in failure ? failure.code : failure;
    expect(actual).toBe(method === 'api-plan' ? 'STIM_CANCELLED' : reason);
    expect(children).toHaveLength(5);
    expect(children.map((child) => child.signalCode)).toEqual(Array(5).fill('SIGKILL'));
  },
);

test('a failed toolchain probe reports the first failing probe in order once every probe has exited', async () => {
  const executor = getExecutor();
  const children: ChildProcess[] = [];
  setExecutor(
    makeExecutor({
      runFileAsync: (file, args, options) => {
        if (file === 'xcrun')
          return new Promise((_, reject) =>
            setTimeout(() => reject(new Error(`no ${args[0]}`)), args[0] === 'swift' ? 100 : 0),
          );
        return executor.runFileAsync(process.execPath, ['-e', 'setTimeout(() => console.log("Tool identity"), 300)'], {
          ...options,
          onSpawn(spawned) {
            children.push(spawned);
            options.onSpawn?.(spawned);
          },
        });
      },
    }),
  );
  await expect(xcodeToolchain('iphonesimulator', testContext({ cwd: root }))).rejects.toThrow('no swift');
  expect(children).toHaveLength(3);
  expect(children.map((child) => child.exitCode)).toEqual([0, 0, 0]);
});

test('an idle native iOS build checks peers before taking a compile slot, then stores and reports the reused artifact', async () => {
  writeNativeXcodeProject(root);
  execFileSync('git', ['init', '-q', root]);
  vi.stubEnv('STIM_BUILD_CACHE', join(home, 'cache'));
  writeFileSync(join(home, 'config.json'), JSON.stringify({ projects: {}, concurrency: { maxBuilds: 1 } }));
  setExecutor(
    makeExecutor({
      runFile(file, args = [], options) {
        if (file === 'git') return execFileSync(file, args, { encoding: 'utf8', cwd: options.cwd ?? root });
        if (file === 'cp') {
          cpSync(args.at(-2)!, args.at(-1)!, { recursive: true });
          return '';
        }
        if (args.includes('simctl'))
          return JSON.stringify({
            runtimes: [
              { identifier: 'iOS-27-0', version: '27.0', name: 'iOS 27.0', platform: 'iOS', isAvailable: true },
            ],
          });
        return 'Xcode 26.0 build 17A';
      },
    }),
  );
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(sharedState, 'machineCapacity').mockReturnValue({
    cpus: 10,
    loadPerCore: 0.1,
    builds: 0,
    maxBuilds: 1,
    maxLoadPerCore: 2,
  });
  const mini = {
    machine: 'mini',
    transport: 'tailscale',
    address: 'mini.tail.ts.net',
    deviceId: 'builder',
    serverKey: 'KKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKA',
    state: 'approved',
    requestedAt: '2026-10-12T00:00:00.000Z',
  } as const;
  mkdirSync(dirname(sharedState.buildMachinesFile()), { recursive: true });
  writeFileSync(sharedState.buildMachinesFile(), JSON.stringify({ version: 2, machines: [mini] }));
  vi.spyOn(offload, 'buildPlacementCandidates').mockReturnValue({ localEnabled: true, machines: [mini] });
  const compile = vi.spyOn(xcode, 'buildXcode').mockRejectedValue(new Error('Must reuse without compiling'));
  const choose = vi.spyOn(offload, 'chooseBuildMachine').mockImplementation(async (options) => {
    expect(options.cacheOnly).toBe(true);
    expect(options.artifact?.fingerprint).toBeTruthy();
    expect(options.artifact?.cacheKey).toBeTruthy();
    return { machine: 'mini', offer: { capacity: {} }, cacheOnly: true } as offload.OffloadChoice;
  });
  vi.spyOn(offload, 'closeOffload').mockImplementation(() => {});
  vi.spyOn(offload, 'offloadBuild').mockImplementation(async ({ expectedFingerprint, request, stagingDir }) => {
    expect(existsSync(join(home, 'build-slots'))).toBe(false);
    expect(request.platform).toBe('ios');
    if (request.platform !== 'ios') throw new Error('wrong platform');
    expect(request.native?.snapshot.hash).toBe(expectedFingerprint);
    const artifactPath = join(stagingDir, 'Native.app');
    write(join(artifactPath, 'Native'), 'peer executable');
    write(
      join(artifactPath, 'Info.plist'),
      '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>org.example.Native</string></dict></plist>',
    );
    return {
      ok: true,
      machine: 'mini',
      cacheHit: true,
      artifactPath,
      serverKey: mini.serverKey,
      compilationCache: xcode.COMPILATION_CACHE_NOT_RUN,
      ccache: { status: 'not-run', hits: null, misses: null, hitRatePercent: null },
      timings: {
        offerMs: 1,
        syncMs: 0,
        workerMs: 0,
        fetchMs: 1,
        totalMs: 2,
        worker: {},
        uploadedBytes: 0,
        artifactBytes: 15,
      },
    };
  });
  const cold = await buildIosOperation(testContext(), root, { remoteBuild: 'auto' });
  expect(cold).toMatchObject({ cacheHit: 'remote', builtOn: 'mini', cacheSkipped: false });
  expect(readFileSync(join(cold.appPath, 'Native'), 'utf8')).toBe('peer executable');
  const warm = await buildIosOperation(testContext(), root, { remoteBuild: 'auto' });
  expect(warm).toMatchObject({ cacheHit: 'local', cacheKey: cold.cacheKey });
  expect(compile).not.toHaveBeenCalled();
  expect(choose).toHaveBeenCalledTimes(1);
});

test('native Xcode planning resolves hosted placement, architecture keys, automatic validation, and refusals', async () => {
  writeNativeXcodeProject(root);
  setExecutor(
    makeExecutor({
      runFile: (file, args) => {
        if (file === 'xcrun' && args.includes('runtimes'))
          return JSON.stringify({
            runtimes: [
              {
                identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-18-0',
                name: 'iOS 18.0',
                version: '18.0',
                platform: 'iOS',
                isAvailable: true,
                supportedDeviceTypes: [
                  {
                    identifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-16',
                    name: 'iPhone 16',
                  },
                ],
              },
            ],
          });
        return 'Xcode 26.0 build 17A';
      },
    }),
  );
  const project = nativeXcodeIosProject(root);
  const plan = project.plan;
  if (!plan || !project.artifact) throw new Error('The native Xcode fixture has no plan or artifact.');

  const autoResolved = {
    context: { projectPath: root, gitCommonDir: null, repoRoot: null },
    settings: { ios: { remote: 'auto' } },
  };
  const autoPlan = await plan({}, autoResolved);
  expect(autoPlan).not.toHaveProperty('refusal');
  expect(autoPlan).toMatchObject({ platform: 'ios', outcome: 'cold', cacheHit: false, placement: 'this machine' });
  const localKey = 'cacheKey' in autoPlan ? autoPlan.cacheKey : null;

  const missingRuntime = await plan(
    {},
    {
      context: { projectPath: root, gitCommonDir: null, repoRoot: null },
      settings: { ios: { remote: 'auto', runtime: 'iOS 99.0' } },
    },
  );
  expect(missingRuntime).toMatchObject({
    refusal: { message: expect.stringContaining('iOS 99.0') },
  });

  const machineResolved = {
    context: { projectPath: root, gitCommonDir: null, repoRoot: null },
    settings: { ios: { remote: 'mac-mini' } },
  };
  const machinePlan = await plan({}, machineResolved);
  expect(machinePlan).toMatchObject({
    refusal: {
      code: 'STIM_BAD_ARG',
      message: expect.stringContaining('ios.remote is mac-mini'),
      remedy: expect.stringContaining('--remote local'),
    },
  });

  const otherArch = hostSimulatorArch() === 'arm64' ? 'x86_64' : 'arm64';
  const hostedChoice = {
    deviceTypeId: 'com.apple.CoreSimulator.SimDeviceType.iPhone-16',
    runtimeId: 'com.apple.CoreSimulator.SimRuntime.iOS-18-0',
    deviceType: 'iPhone 16',
    runtime: 'iOS 18.0',
    architecture: otherArch,
  } as const;
  const spy = vi.spyOn(planPlacement, 'planHostedDevice').mockResolvedValueOnce({
    kind: 'hosted',
    placement: 'mac-mini',
    choice: hostedChoice,
  });
  const hostedPlan = await plan(
    { remoteBuild: 'builder-1' },
    {
      context: { projectPath: root, gitCommonDir: null, repoRoot: null },
      settings: { ios: { remote: 'remote', deviceType: 'iPhone 16', runtime: 'iOS 18.0' } },
    },
  );
  expect(spy).toHaveBeenCalledWith(
    expect.objectContaining({
      platform: 'ios',
      machine: 'auto',
      buildMachine: 'builder-1',
      placement: 'remote',
      selectors: { deviceType: 'iPhone 16', runtime: 'iOS 18.0' },
      sameKey: expect.any(Function),
    }),
  );
  const firstCall = spy.mock.calls[0]?.[0];
  expect(firstCall?.sameKey({ ...hostedChoice, architecture: hostSimulatorArch() })).toBe(true);
  expect(firstCall?.sameKey(hostedChoice)).toBe(false);
  expect(hostedPlan).toMatchObject({ platform: 'ios', outcome: 'cold', placement: 'mac-mini' });
  const baseContext = nativeXcodeIdentityContext(root, testContext());
  const hostedArtifact = await project.artifact({
    ...baseContext,
    target: { ...baseContext.target, keyArch: otherArch },
  });
  const hostedIdentity = await hostedArtifact.identity();
  assert('key' in hostedIdentity);
  expect('cacheKey' in hostedPlan ? hostedPlan.cacheKey : null).toBe(hostedIdentity.key);
  expect('cacheKey' in hostedPlan ? hostedPlan.cacheKey : null).not.toBe(localKey);

  spy.mockResolvedValueOnce({
    kind: 'refused',
    code: 'STIM_HOSTING_REFUSED',
    message: 'No approved remote Mac is available.',
    remedy: 'Approve a remote Mac or use --remote local.',
  });
  expect(
    await plan(
      {},
      {
        context: { projectPath: root, gitCommonDir: null, repoRoot: null },
        settings: { ios: { remote: 'remote-only' } },
      },
    ),
  ).toEqual({
    refusal: {
      code: 'STIM_HOSTING_REFUSED',
      message: 'No approved remote Mac is available.',
      remedy: 'Approve a remote Mac or use --remote local.',
    },
  });
  spy.mockRestore();
});
