import * as artifacts from '../commands/ios/artifact.ts';
import { readBuildHistory, workspaceNativeRunClaim } from '@stim-cli/core/state';
import { testContext } from './_context.ts';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  promises as fs,
  readFileSync,
  symlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { buildIosOperation } from '../commands/ios/build.ts';
import { DEFAULT_DEPS } from '../commands/ios/dependencies.ts';
import { buildCacheKey, filesystemBuildCapability } from '../cache/build-cache.ts';
import { skippedMissReason } from '../cache/miss-reason.ts';
import { ACTIVE_BUILD_KEY, parseActiveBuild } from '../engine/build-progress.ts';
import { requestNativeRunCancel } from '../engine/native-run.ts';
import { COMPILATION_CACHE_NOT_RUN } from '../engine/xcode.ts';
import { getExecutor } from '../exec.ts';
import type { IosProject } from '../integrations/ios-project.ts';
import { projectRegistry } from '../integrations/projects.ts';

import { workspaceDir } from '../workspace/paths.ts';
import { readWorkspaceState, writeWorkspaceState } from '../workspace/workspace-state.ts';

let controller = new AbortController();
const buildContext = () => testContext({ signal: controller.signal });

let scratch: string;
let root: string;
let compilations: number;
let failBuild: boolean;
let cancelBuild: boolean;
let copies: string[];
let projectBundleId: string | null;
let linkedApp: boolean;
let offloadRuntime: (() => string | null) | undefined;
let preparations: number;
let events: string[];
let runsProjectNode: boolean;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'stim-ios-build-'));
  root = join(scratch, 'project');
  mkdirSync(root);
  vi.stubEnv('STIM_HOME', join(scratch, 'state'));
  vi.stubEnv('STIM_BUILD_CACHE', join(scratch, 'cache'));
  writeFileSync(join(root, 'Main.swift'), 'original');
  writeFileSync(join(root, '.stim.json'), JSON.stringify({ optimizations: { releaseBundleSwap: false } }));
  compilations = 0;
  preparations = 0;
  events = [];
  runsProjectNode = false;
  failBuild = false;
  cancelBuild = false;
  controller = new AbortController();
  copies = [];
  projectBundleId = 'org.example.native';
  linkedApp = false;
  offloadRuntime = undefined;
  const runFile = getExecutor().runFileAsync;
  vi.spyOn(getExecutor(), 'runFileAsync').mockImplementation(async (command, args, options) => {
    if (command === 'plutil') {
      const plist = readFileSync(String(args?.at(-1)), 'utf8');
      return JSON.stringify({ CFBundleIdentifier: plist.match(/<string>([^<]+)<\/string>/)?.[1] });
    }
    return runFile(command, args, options);
  });
  const project: IosProject = {
    isExpo: false,
    targets: [],
    eas: false,
    bundleId: () => projectBundleId,
    schemeProblem: () => null,
    runtimeKind: () => 'process',
    runtime: () => {
      throw new Error('Build-only must not create a runtime.');
    },
    artifact({ configuration, target }) {
      offloadRuntime = target.offloadRuntime;
      const hash = createHash('sha256')
        .update(readFileSync(join(root, 'Main.swift')))
        .digest('hex');
      const identity = {
        hash,
        key: buildCacheKey('ios', hash, {
          configuration: configuration ?? 'Debug',
          isSimulator: true,
          ...(target.keyArch ? { arch: target.keyArch } : {}),
        }),
      };
      return {
        identity: async () => identity,
        cache: () => filesystemBuildCapability(),
        ...(runsProjectNode ? { runsProjectNode: true as const } : {}),
        prepare: async (_beforePrepare, beforeProjectNode) => {
          beforeProjectNode?.();
          preparations++;
          events.push('prepare');
        },
        reconcile: async () => ({ identity, rekeyedBy: [], mutationLabel: '' }),
        validate: async () => identity,
        validateExternal: () => {},
        materialize: async (path, { ownTemporary }) => {
          const directory = mkdtempSync(join(scratch, 'materialized-'));
          copies.push(directory);
          ownTemporary(directory);
          const app = join(directory, 'Native.app');
          cpSync(path, app, { recursive: true, verbatimSymlinks: true });
          return app;
        },
        compile: async () => {
          compilations++;
          expect(target.udid).toBeNull();
          expect(target.destination).toBe('generic/platform=iOS Simulator');
          if (cancelBuild) {
            const active = parseActiveBuild(readWorkspaceState(root)?.[ACTIVE_BUILD_KEY]);
            if (!active) throw new Error('Expected an active build claim');
            requestNativeRunCancel(root, active.claim.claimId);
            const cancelled = controller;
            controller = new AbortController();
            cancelled.abort('SIGINT');
          }
          if (cancelBuild || failBuild)
            throw Object.assign(new Error('Compiler interrupted'), { code: 'COMPILER_FAILED' });
          const appPath = join(root, 'Native.app');
          mkdirSync(appPath, { recursive: true });
          writeFileSync(
            join(appPath, 'Info.plist'),
            '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>org.example.native</string></dict></plist>',
          );
          writeFileSync(
            join(appPath, 'Native'),
            `${readFileSync(join(root, 'Main.swift'), 'utf8')}:${configuration}:${target.arch}`,
          );
          const alias = join(appPath, 'Alias');
          if (linkedApp && !existsSync(alias)) symlinkSync('Native', alias);
          return {
            ok: true,
            appPath,
            bundleId: 'org.example.native',
            scheme: 'Native',
            project: {
              dir: root,
              path: join(root, 'Native.xcodeproj'),
              kind: 'project',
              flag: '-project',
              name: 'Native',
            },
            derivedDataPath: root,
            productsDir: root,
            durationMs: 1,
            transcriptLines: 1,
            compilationCache: COMPILATION_CACHE_NOT_RUN,
          };
        },
        explain: () => ({ reason: skippedMissReason('No matching native app'), diff: null }),
        untrackedLine: () => null,
        expoCache: null,
        offload: null,
      };
    },
  };
  vi.spyOn(projectRegistry, 'selectIos').mockReturnValue({ id: 'fixture', load: async () => project });
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(scratch, { recursive: true, force: true });
});

test.each([
  ['the ios.runtime setting', { runtime: '26.0' }, 'com.apple.CoreSimulator.SimRuntime.iOS-26-0'],
  [
    'no setting, skipping a runtime whose only iPhone is a special model',
    {},
    'com.apple.CoreSimulator.SimRuntime.iOS-27-0',
  ],
])('build offload uses the runtime stim ios would pick from %s', async (_case, ios, expected) => {
  writeFileSync(join(root, '.stim.json'), JSON.stringify({ optimizations: { releaseBundleSwap: false }, ios }));
  const runtime = (version: string, iphone: string) => ({
    identifier: `com.apple.CoreSimulator.SimRuntime.iOS-${version.replace('.', '-')}`,
    name: `iOS ${version}`,
    version,
    platform: 'iOS',
    isAvailable: true,
    supportedDeviceTypes: [
      { identifier: `com.apple.CoreSimulator.SimDeviceType.${iphone.replaceAll(' ', '-')}`, name: iphone },
    ],
  });
  const runFile = getExecutor().runFile;
  vi.spyOn(getExecutor(), 'runFile').mockImplementation((command, args, options) => {
    if (command === 'xcrun' && JSON.stringify(args) === JSON.stringify(['simctl', 'list', 'runtimes', '--json']))
      return JSON.stringify({
        runtimes: [runtime('26.0', 'iPhone 17'), runtime('27.0', 'iPhone 18 Pro'), runtime('27.1', 'iPhone Duo')],
      });
    return runFile(command, args, options);
  });
  await buildIosOperation(buildContext(), root, { remoteBuild: 'local' });
  expect(offloadRuntime?.()).toBe(expected);
});

test('a local iOS build that runs project Node warns before preparing when PATH has another Node than the installed pin', async () => {
  writeFileSync(join(root, '.nvmrc'), '999.0.0\n');
  const nvm = join(scratch, 'nvm');
  mkdirSync(join(nvm, 'versions', 'node', 'v999.0.0', 'bin'), { recursive: true });
  writeFileSync(join(nvm, 'versions', 'node', 'v999.0.0', 'bin', 'node'), '');
  vi.stubEnv('NVM_DIR', nvm);
  vi.stubEnv('PATH', dirname(process.execPath));
  runsProjectNode = true;
  const stderr: string[] = [];
  const output = (_stream: unknown, text: string) => {
    stderr.push(text);
    if (text.includes('on PATH is not Node')) events.push('warning');
  };
  await buildIosOperation(testContext({ signal: controller.signal, output }), root, { remoteBuild: 'local' });
  expect([preparations, compilations]).toEqual([1, 1]);
  expect(stderr.filter((line) => line.includes('is not Node 999.0.0, which .nvmrc 999.0.0 selects'))).toHaveLength(1);
  expect(events).toEqual(['warning', 'prepare']);
});

test('build-only preserves built-in local placement on a non-Mac host', async () => {
  vi.spyOn(DEFAULT_DEPS, 'hostPlatform').mockReturnValue('linux');
  await expect(buildIosOperation(buildContext(), root, { remoteBuild: 'local' })).resolves.toMatchObject({
    bundleId: 'org.example.native',
  });
  expect(compilations).toBe(1);
});

test('a built-in build-only scheme refusal occurs before the native-run claim', async () => {
  const selected = projectRegistry.selectIos(root);
  if ('problem' in selected) throw new Error(selected.problem.message);
  const project = await selected.load({});
  vi.spyOn(project, 'schemeProblem').mockImplementation(() => {
    expect(existsSync(workspaceNativeRunClaim(root))).toBe(false);
    return { code: 'STIM_BAD_ARG', message: 'Unknown scheme' };
  });
  await expect(
    buildIosOperation(buildContext(), root, { scheme: 'Missing', remoteBuild: 'local' }),
  ).rejects.toMatchObject({
    code: 'STIM_BAD_ARG',
    message: 'Unknown scheme',
  });
});

test.each(['failure', 'cancellation'])(
  'build %s releases its claim and permits recovery without stopping an existing simulator',
  async (mode) => {
    const existing = { udid: 'existing' };
    writeWorkspaceState(root, { ios: existing });
    failBuild = mode === 'failure';
    cancelBuild = mode === 'cancellation';
    await expect(buildIosOperation(buildContext(), root, { remoteBuild: 'local' })).rejects.toMatchObject({
      code: cancelBuild ? 'STIM_CANCELLED' : 'COMPILER_FAILED',
    });
    expect(readWorkspaceState(root)?.ios).toEqual(existing);
    expect(parseActiveBuild(readWorkspaceState(root)?.[ACTIVE_BUILD_KEY])).toBeNull();
    failBuild = cancelBuild = false;
    const recovered = await buildIosOperation(buildContext(), root, { remoteBuild: 'local' });
    expect(existsSync(recovered.appPath)).toBe(true);
    expect(readWorkspaceState(root)?.ios).toEqual(existing);
  },
);

test('cancelling an app export drains the copy before cleanup and permits recovery', async () => {
  const existing = { udid: 'existing' };
  writeWorkspaceState(root, { ios: existing });
  const copy = fs.cp;
  let began!: (value: boolean) => void;
  const copying = new Promise<boolean>((resolve) => {
    began = resolve;
  });
  let finish!: () => void;
  const completion = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let destination = '';
  const hold = async (to: string, run: () => Promise<unknown>) => {
    destination = to;
    await run();
    began(true);
    await completion;
  };
  if (process.platform === 'darwin') {
    const runFile = vi.mocked(getExecutor().runFileAsync).getMockImplementation();
    vi.mocked(getExecutor().runFileAsync).mockImplementation(async (command, args, options) => {
      const to = String(args.at(-1));
      if (command !== 'cp' || destination || !to.startsWith(join(workspaceDir(root), 'artifacts')))
        return (await runFile?.(command, args, options)) ?? '';
      await hold(to, () => copy(String(args.at(-2)), to, { recursive: true }));
      return '';
    });
  } else vi.spyOn(fs, 'cp').mockImplementationOnce((...args) => hold(String(args[1]), () => copy(...args)));
  const operation = buildIosOperation(buildContext(), root, { remoteBuild: 'local' });
  let settled = false;
  void operation.then(
    () => {
      return (settled = true);
    },
    () => {
      return (settled = true);
    },
  );
  try {
    expect(await Promise.race([copying, operation.then(() => false)])).toBe(true);
    controller.abort('SIGINT');
    await vi.advanceTimersByTimeAsync(10);
    expect(settled).toBe(false);
    expect(existsSync(join(destination, 'Native'))).toBe(true);
  } finally {
    finish();
  }
  await expect(operation).rejects.toMatchObject({ code: 'STIM_CANCELLED' });
  expect(await fs.readdir(join(workspaceDir(root), 'artifacts'))).toEqual([]);
  expect(parseActiveBuild(readWorkspaceState(root)?.[ACTIVE_BUILD_KEY])).toBeNull();
  expect(readWorkspaceState(root)?.ios).toEqual(existing);
  controller = new AbortController();
  const recovered = await buildIosOperation(buildContext(), root, { remoteBuild: 'local' });
  expect(existsSync(join(recovered.appPath, 'Native'))).toBe(true);
});

test('cancellation after exporting the app still refuses the result and removes the export', async () => {
  const acquire = artifacts.acquireIosArtifact;
  vi.spyOn(artifacts, 'acquireIosArtifact').mockImplementationOnce(async (...args) => {
    const result = await acquire(...args);
    if (result.ok) {
      const release = result.artifact.release.bind(result.artifact);
      result.artifact.release = async () => {
        controller.abort('SIGINT');
        await release();
      };
    }
    return result;
  });
  await expect(buildIosOperation(buildContext(), root, { remoteBuild: 'local' })).rejects.toMatchObject({
    code: 'STIM_CANCELLED',
  });
  expect(await fs.readdir(join(workspaceDir(root), 'artifacts'))).toEqual([]);
  expect(readBuildHistory(readWorkspaceState(root)).ios).toEqual([
    expect.objectContaining({ result: 'cancelled', errorCode: 'STIM_CANCELLED' }),
  ]);
});

test.skipIf(process.platform !== 'darwin')(
  'an unresolved cp cleanup error during app export keeps the source artifact and export directory',
  async () => {
    const cleanupError = Object.assign(new Error('cp cleanup unresolved'), {
      code: 'STIM_CLAIM_UNAVAILABLE',
      reportCleanup: true,
    });
    const acquire = artifacts.acquireIosArtifact;
    let released = false;
    let sourcePath = '';
    vi.spyOn(artifacts, 'acquireIosArtifact').mockImplementationOnce(async (...args) => {
      const result = await acquire(...args);
      if (result.ok) {
        sourcePath = result.artifact.path;
        result.artifact.release = async () => {
          released = true;
        };
      }
      return result;
    });
    let destination = '';
    const runFile = vi.mocked(getExecutor().runFileAsync).getMockImplementation();
    vi.mocked(getExecutor().runFileAsync).mockImplementation(async (command, args, options) => {
      const to = String(args.at(-1));
      if (command !== 'cp' || destination || !to.startsWith(join(workspaceDir(root), 'artifacts')))
        return (await runFile?.(command, args, options)) ?? '';
      destination = to;
      mkdirSync(to, { recursive: true });
      writeFileSync(join(to, 'in-flight'), 'busy');
      throw cleanupError;
    });
    await expect(buildIosOperation(buildContext(), root, { remoteBuild: 'local' })).rejects.toBe(cleanupError);
    expect(released).toBe(false);
    expect(existsSync(sourcePath)).toBe(true);
    expect(existsSync(join(destination, 'in-flight'))).toBe(true);
  },
);
