import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { processContext } from '../cli-operation.ts';
import { androidProcessRuntime } from '../commands/android/launch.ts';
import { devServerReadiness } from '../commands/native-runtime.ts';
import { LAUNCH_UNVERIFIED } from '../engine/launch-verify.ts';
import { getExecutor } from '../exec.ts';
import type { AndroidProject } from '../integrations/android-project.ts';
import { withIosOperationScope } from '../integrations/ios-operation-scope.ts';
import type { IosProject } from '../integrations/ios-project.ts';
import { projectRegistry } from '../integrations/projects.ts';
import { devServerAnswers, devServerProbeOf } from '../ports.ts';
import { fillDevServerUrl } from '../project-plugin.ts';
import { detectDevServer, devServerProbeAt, MODE_COMMAND } from '../stimd/metro/state.ts';
import { writeWorkspaceState } from '../workspace/workspace-state.ts';

let dir: string;
let home: string;
let root: string;
let pluginDir: string;

function write(path: string, text = '') {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

const MODULE = `export const createProjectPlugin = () => ({
  ios: {
    cacheIneligible: 'fixture',
    configurationProblem: () => null,
    bundleId: () => 'dev.stim.fixture',
    simulator: () => null,
    incremental: () => undefined,
    build: ({ env }) => ({ argv: [process.execPath], env }),
    result: () => ({ app: null, diagnostics: [] }),
    doctor: () => [],
  },
  android: {
    variantProblem: () => null,
    build: ({ env }) => ({ argv: [process.execPath], env }),
    result: () => ({ apk: null, diagnostics: [] }),
  },
});
`;

const devServer = {
  command: ['bun', 'node_modules/.bin/fixture', 'start', '{port}'],
  env: { FIXTURE_URL: '{devServerUrl}', FIXTURE_PORT: '{port}' },
  ready: { path: '/client.js' },
};

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'stim-plugin-dev-server-')));
  home = join(dir, 'home');
  vi.stubEnv('STIM_HOME', home);
  pluginDir = join(home, 'stim-plugin-fixture');
  write(
    join(pluginDir, 'package.json'),
    JSON.stringify({
      name: 'stim-plugin-fixture',
      version: '1.0.0',
      stimPlugin: {
        kinds: { project: 3 },
        project: {
          id: 'fixture',
          name: 'Fixture',
          markers: ['fixture.marker'],
          module: 'plugin.mjs',
          devServer,
          targets: {
            ios: { launch: { arguments: ['-Static', '1'], devServerArguments: ['-DevServerURL', '{devServerUrl}'] } },
            android: { launch: { extras: { Static: '1' }, devServerExtras: { DevServerURL: '{devServerUrl}/app' } } },
          },
        },
      },
    }),
  );
  write(join(pluginDir, 'plugin.mjs'), MODULE);
  write(join(home, 'config.json'), JSON.stringify({ plugins: [pluginDir] }));
  root = join(dir, 'app');
  write(join(root, 'fixture.marker'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const resolved = (at: string) => ({
  context: { projectPath: at, gitCommonDir: null, repoRoot: null },
  settings: {},
});

function useIos<T>(use: (project: IosProject) => Promise<T>) {
  const selected = projectRegistry.selectIos(root);
  if (!('load' in selected)) throw new Error(selected.problem.message);
  return withIosOperationScope(processContext(root), async (scope) => use(await selected.load({}, scope)));
}

function useAndroid<T>(use: (project: AndroidProject) => Promise<T>) {
  const selected = projectRegistry.selectAndroid(root);
  if (!('load' in selected)) throw new Error(selected.problem.message);
  return withIosOperationScope(processContext(root), async (scope) => use(await selected.load(resolved(root), scope)));
}

const prepared = (metroPort: number) =>
  vi.fn<() => Promise<{ ok: true; prepared: { metroPort: number } }>>(async () => ({
    ok: true,
    prepared: { metroPort },
  }));

const embedded = async () => {
  throw new Error('a plugin launch never embeds JavaScript');
};

function androidBuild(release: boolean): Parameters<AndroidProject['runtime']>[0]['build'] {
  return {
    variant: release ? 'release' : null,
    release,
    profile: undefined,
    cas: null,
    cache: { read: false, write: false, remote: false },
    compilerCache: 'none',
    gradleBuildCache: false,
    pch: 'auto',
    targetAbiOnly: true,
  };
}

test('{devServerUrl} becomes the URL of the dev server on this machine, wherever it appears in a value', () => {
  expect(fillDevServerUrl('{devServerUrl}', 8090)).toBe('http://localhost:8090');
  expect(fillDevServerUrl('url={devServerUrl}/a?b={devServerUrl}', 8091)).toBe(
    'url=http://localhost:8091/a?b=http://localhost:8091',
  );
});

test('a record holds a probe only as an object with a string path', () => {
  expect(devServerProbeOf({ probe: { path: '/client.js' } })).toEqual({ path: '/client.js' });
  for (const record of [{}, null, 'x', { probe: null }, { probe: { path: 3 } }, { probe: '/client.js' }])
    expect(devServerProbeOf(record)).toBeNull();
});

describe('the probe of a dev server', () => {
  let server: Server;
  let port: number;

  beforeEach(async () => {
    server = createServer((req, res) => {
      res.statusCode = req.url === '/client.js' || req.url === '/status' ? 200 : req.url === '/moved' ? 302 : 404;
      res.end(req.url === '/client.js' ? 'x'.repeat(200_000) : req.url === '/status' ? 'not Metro' : 'not found');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    port = typeof address === 'object' && address ? address.port : 0;
  });

  afterEach(() => {
    server.close();
  });

  test('answers when the recorded path returns 2xx, and a missing probe needs Metro own /status answer', async () => {
    expect(await devServerAnswers(port, { path: '/client.js' })).toBe(true);
    expect(await devServerAnswers(port, { path: '/moved' })).toBe(false);
    expect(await devServerAnswers(port, { path: '/status' })).toBe(true);
    expect(await devServerAnswers(port, null)).toBe(false);
  });

  test('does not answer on a port nothing listens on', async () => {
    server.close();
    await once(server, 'close');
    expect(await devServerAnswers(port, { path: '/client.js' })).toBe(false);
  });

  test('a verified launch stays verified only while the dev server it names answers', async () => {
    const phase = vi.fn<(label: string, text: string) => void>();
    expect(await devServerReadiness({ state: true }, { port, path: '/client.js' }, phase)).toEqual({ state: true });
    expect(phase).toHaveBeenLastCalledWith('verify', `dev server answers on port ${port}`);
    expect(await devServerReadiness({ state: true }, { port, path: '/missing' }, phase)).toEqual({
      state: LAUNCH_UNVERIFIED,
    });
    expect(await devServerReadiness({ state: true }, { port }, phase)).toEqual({ state: LAUNCH_UNVERIFIED });
    expect(await devServerReadiness({ state: true }, null, phase)).toEqual({ state: true });
    expect(await devServerReadiness({ state: false }, { port, path: '/missing' }, phase)).toEqual({ state: false });
    expect(phase).toHaveBeenCalledTimes(3);
  });
});

test('the selected plugin with devServer serves stim start, and metro.command still wins', () => {
  expect(projectRegistry.projectProblem(root, 'dev-server')).toBeNull();
  expect(projectRegistry.pluginDevServer(root)).toEqual({
    package: 'stim-plugin-fixture',
    dir: pluginDir,
    devServer,
  });
  expect(detectDevServer(root)).toMatchObject({ mode: MODE_COMMAND, config: 'stim-plugin-fixture' });
  expect(detectDevServer(root, ['node', 'server.js', '{port}'])).toEqual({ mode: MODE_COMMAND, config: null });
});

test('a Debug iOS launch ensures the dev server and passes its URL after the static arguments', async () => {
  await useIos(async (project) => {
    expect(project.hostedUnsupported).toContain('launch arguments');
    expect(project.debugHostedUnsupported).toBeUndefined();
    const prepareMetro = prepared(8090);
    const runtime = project.runtime({ configuration: 'Debug', prepareMetro, prepareEmbedded: embedded });
    expect(runtime.kind).toBe('process');
    expect(await runtime.prepare()).toEqual({ ok: true, prepared: { metroPort: null } });
    expect(prepareMetro).toHaveBeenCalledTimes(1);
    const launchArguments = ['-Static', '1', '-DevServerURL', 'http://localhost:8090'];
    expect(runtime.launchArguments).toEqual(launchArguments);
    expect(runtime.devServer).toEqual({ port: 8090, path: '/client.js' });
    const launch = vi.fn<() => Promise<{ pid: number }>>(async () => ({ pid: 1 }));
    await runtime.launch({ metroPort: null }, { devMenuParams: false, lanAddress: null, launch });
    expect(launch).toHaveBeenCalledWith(expect.objectContaining({ metroPort: null, launchArguments }));
  });
});

test('a Release iOS launch starts no dev server and passes only the static arguments', async () => {
  await useIos(async (project) => {
    const prepareMetro = prepared(8090);
    const runtime = project.runtime({ configuration: 'Release', prepareMetro, prepareEmbedded: embedded });
    expect(await runtime.prepare()).toEqual({ ok: true, prepared: { metroPort: null } });
    expect(prepareMetro).not.toHaveBeenCalled();
    expect(runtime.launchArguments).toEqual(['-Static', '1']);
    expect(runtime.devServer ?? null).toBeNull();
  });
});

test.each([
  ['the probe Stim recorded for the server on the port', { mode: MODE_COMMAND, probe: { path: '/ready' } }, '/ready'],
  ['Metro for a recorded server with no probe', { mode: 'bare-inproc' }, undefined],
])('a debug launch checks %s, not the manifest', async (_name, supervisor, path) => {
  writeWorkspaceState(root, { supervisor });
  await useIos(async (project) => {
    const runtime = project.runtime({
      configuration: 'Debug',
      prepareMetro: prepared(8090),
      prepareEmbedded: embedded,
    });
    await runtime.prepare();
    expect(runtime.devServer).toEqual(path ? { port: 8090, path } : { port: 8090 });
  });
});

test('a server Stim did not start is probed as Stim would start one', () => {
  expect(devServerProbeAt(root, null)).toEqual({ path: '/client.js' });
  expect(devServerProbeAt(root, ['node', 'server.js', '{port}'])).toBeNull();
  writeWorkspaceState(root, { supervisor: { mode: MODE_COMMAND, probe: { path: '/ready' } } });
  expect(devServerProbeAt(root, ['node', 'server.js', '{port}'])).toEqual({ path: '/ready' });
});

test('a debug Android launch ensures the dev server, reverses its port and passes its URL beside the static extras', async () => {
  const adb = vi.spyOn(getExecutor(), 'runFileAsync').mockResolvedValue('');
  await useAndroid(async (project) => {
    const prepareMetro = prepared(8092);
    const runtime = project.runtime({ build: androidBuild(false), prepareMetro, phase: () => {} });
    expect(await runtime.prepare()).toEqual({ ok: true, prepared: { metroPort: null } });
    const launchExtras = { Static: '1', DevServerURL: 'http://localhost:8092/app' };
    expect(runtime.launchExtras).toEqual(launchExtras);
    expect(runtime.devServer).toEqual({ port: 8092, path: '/client.js' });
    const launchRelease = vi.fn<() => Promise<object>>(async () => ({}));
    const launch = vi.fn<() => Promise<object>>(async () => ({}));
    await runtime.launch(
      { metroPort: null },
      {
        serial: 'emulator-5554',
        androidPackage: 'dev.stim.fixture',
        physical: false,
        remoteDevice: null,
        launch,
        launchRelease,
      },
    );
    expect(adb).toHaveBeenCalledWith(
      'adb',
      ['-s', 'emulator-5554', 'reverse', 'tcp:8092', 'tcp:8092'],
      expect.anything(),
    );
    expect(launchRelease).toHaveBeenCalledWith({
      serial: 'emulator-5554',
      packageName: 'dev.stim.fixture',
      launchExtras,
    });
    expect(launch).not.toHaveBeenCalled();
  });
});

test('a failed adb reverse fails the debug Android launch before the app starts', async () => {
  vi.spyOn(getExecutor(), 'runFileAsync').mockRejectedValue(new Error('device offline'));
  await useAndroid(async (project) => {
    const runtime = project.runtime({ build: androidBuild(false), prepareMetro: prepared(8093), phase: () => {} });
    await runtime.prepare();
    const launchRelease = vi.fn<() => Promise<object>>(async () => ({}));
    expect(
      await runtime.launch(
        { metroPort: null },
        {
          serial: 'emulator-5554',
          androidPackage: 'dev.stim.fixture',
          physical: false,
          remoteDevice: null,
          launch: vi.fn<() => Promise<object>>(),
          launchRelease,
        },
      ),
    ).toMatchObject({ failed: true, reason: expect.stringContaining('adb reverse tcp:8093 tcp:8093 failed') });
    expect(launchRelease).not.toHaveBeenCalled();
  });
});

test('a release Android launch starts no dev server and passes only the static extras', async () => {
  await useAndroid(async (project) => {
    const prepareMetro = prepared(8092);
    const runtime = project.runtime({ build: androidBuild(true), prepareMetro, phase: () => {} });
    await runtime.prepare();
    expect(prepareMetro).not.toHaveBeenCalled();
    expect(runtime.launchExtras).toEqual({ Static: '1' });
  });
});

test('a declared Android build command gets the dev server and its URL in a debug launch too', async () => {
  write(
    join(pluginDir, 'package.json'),
    JSON.stringify({
      name: 'stim-plugin-fixture',
      version: '1.0.0',
      stimPlugin: {
        kinds: { project: 3 },
        project: {
          id: 'fixture',
          name: 'Fixture',
          markers: ['fixture.marker'],
          devServer,
          targets: {
            android: {
              build: { debug: ['fixture', '--apk', '{output}'], output: 'apk' },
              launch: { devServerExtras: { DevServerURL: '{devServerUrl}' } },
            },
          },
        },
      },
    }),
  );
  await useAndroid(async (project) => {
    const runtime = project.runtime({ build: androidBuild(false), prepareMetro: prepared(8094), phase: () => {} });
    await runtime.prepare();
    expect(runtime.launchExtras).toEqual({ DevServerURL: 'http://localhost:8094' });
  });
});

test('a relaunch of an installed app reverses the port of the dev server its record names before the app starts', async () => {
  const adb = vi.spyOn(getExecutor(), 'runFileAsync').mockResolvedValue('');
  const runtime = androidProcessRuntime(
    async () => ({ ok: true, prepared: { metroPort: null } }),
    'process',
    { DevServerURL: 'http://localhost:8095' },
    { port: 8095, path: '/client.js' },
  );
  const launchRelease = vi.fn<() => Promise<object>>(async () => ({}));
  await runtime.launch(
    { metroPort: null },
    {
      serial: 'emulator-5554',
      androidPackage: 'dev.stim.fixture',
      physical: false,
      remoteDevice: null,
      launch: vi.fn<() => Promise<object>>(),
      launchRelease,
    },
  );
  expect(adb).toHaveBeenCalledWith(
    'adb',
    ['-s', 'emulator-5554', 'reverse', 'tcp:8095', 'tcp:8095'],
    expect.anything(),
  );
  expect(launchRelease).toHaveBeenCalledWith({
    serial: 'emulator-5554',
    packageName: 'dev.stim.fixture',
    launchExtras: { DevServerURL: 'http://localhost:8095' },
  });
});
