import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';

import { configDir } from '@stim-cli/core';
import type { BuildStartParams } from '@stim-cli/core/protocol';
import { processContext } from '../cli-operation.ts';
import { createOwnedIosSim, ownedSimName } from '../devices/ios.ts';
import { teardownOwnedIosSim } from '../devices/teardown.ts';
import type { DoctorContext } from '../diagnostics/doctor.ts';
import { withIosOperationScope } from '../integrations/ios-operation-scope.ts';
import type { IosArtifactContext } from '../integrations/ios-project.ts';
import { runPluginIosBuild } from '../integrations/plugin-ios.ts';
import { projectRegistry } from '../integrations/projects.ts';
import { BuildHost } from '../job/offload/host.ts';
import { runOffloadWorker } from '../job/offload/worker.ts';
import { manifestDigest } from '../offload/manifest.ts';
import { resolveOptimizations } from '../optimizations.ts';
import { sourceManifest } from '../offload/native-source.ts';
import { setWritable } from '../engine-store/tree.ts';
import { removePlugin } from '../plugin-store.ts';
import { withWorkspaceProcessLock } from '../engine/workspace-process-lock.ts';
import { installPlugin } from './_shipped-plugin.ts';

const fixture = vi.hoisted(() => ({ dir: '' }));

vi.mock('../shipped-plugins.ts', () => ({
  shippedPluginDir: (name: string) => (name === 'fixture' ? fixture.dir : null),
  shippedPluginNames: () => ['fixture'],
}));
vi.mock('../devices/ios.ts', async (actual) => ({
  ...(await actual<typeof import('../devices/ios.ts')>()),
  createOwnedIosSim: vi.fn<typeof import('../devices/ios.ts').createOwnedIosSim>(async (label) => ({
    udid: 'PROBE-SIM',
    name: `stim-${label}`,
    deviceType: null,
    runtime: null,
  })),
  bootIosSim: vi.fn<typeof import('../devices/ios.ts').bootIosSim>(async () => {}),
  listAllIosSimsAsync: vi.fn<typeof import('../devices/ios.ts').listAllIosSimsAsync>(async () => []),
}));
vi.mock('../integrations/plugin-ios.ts', async (actual) => {
  const module = await actual<typeof import('../integrations/plugin-ios.ts')>();
  return { ...module, runPluginIosBuild: vi.fn<typeof module.runPluginIosBuild>(module.runPluginIosBuild) };
});
vi.mock('../engine/device-capacity.ts', async (actual) => ({
  ...(await actual<typeof import('../engine/device-capacity.ts')>()),
  withDeviceBootAdmission: vi.fn<(device: unknown, boot: () => Promise<unknown>) => Promise<unknown>>(
    async (_device, boot) => boot(),
  ),
}));
const kit = vi.hoisted((): { memberTimeoutMs: number | undefined } => ({ memberTimeoutMs: undefined }));
vi.mock('../kit-host.ts', async (actual) => {
  const module = await actual<typeof import('../kit-host.ts')>();
  return {
    ...module,
    startKitWorker: (options: Parameters<typeof module.startKitWorker>[0]) =>
      module.startKitWorker({
        ...options,
        project: options.project && {
          ...options.project,
          memberTimeoutMs: kit.memberTimeoutMs ?? options.project.memberTimeoutMs,
        },
      }),
  };
});
vi.mock('../devices/teardown.ts', async (actual) => ({
  ...(await actual<typeof import('../devices/teardown.ts')>()),
  teardownOwnedIosSim: vi.fn<typeof import('../devices/teardown.ts').teardownOwnedIosSim>(async () => ({
    status: 'torn-down',
  })),
}));

const MARKER = 'fixture.project';
const PINS = { tool: '1.0' };
const BUILD = '#!/bin/sh\nenv > env-seen.txt\necho "error: fixture failed"\nexit 3\n';

let root: string;
let loads: string;
let execEnv: string;
let tools: string;
let commit: string;
const saved = { ...process.env };
const stdin = Object.getOwnPropertyDescriptor(process, 'stdin');

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-C', dir, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@t',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@t',
    },
  }).trim();
}

function write(path: string, text: string, mode = 0o644): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  chmodSync(path, mode);
}

const MODULE = `import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
appendFileSync(LOADS, 'loaded\\n');
export function createProjectPlugin(host) {
  return {
    ios: {
      simulator: (root) =>
        existsSync(join(root, 'modules.json'))
          ? { reason: 'it reads its modules on a simulator', buildOnly: { message: 'needs a simulator', remedy: 'Run stim ios.' } }
          : null,
      build: ({ root, scheme, configuration, simulator, arch, env }) => ({
        argv: [join(root, 'build.sh')],
        env: { ...env, FIXTURE_SIM: simulator ?? 'none', FIXTURE_SCHEME: scheme ?? 'none', FIXTURE_CONFIGURATION: configuration ?? 'none', FIXTURE_ARCH: arch },
      }),
      result: ({ lines }) => ({ app: null, diagnostics: lines.filter((line) => line.startsWith('error: ')) }),
      doctor: () => [{ code: 'fixture-tools', level: 'cost', title: 'No fixture tool', detail: 'missing', fix: null }],
      offload: {
        plan: (root, env) => ({
          pins: { tool: '1.0' },
          payload: { greeting: env.FIXTURE_GREETING ?? 'unset' },
          checkout: { name: 'shop-app', sibling: null },
        }),
        check: (pins, payload) =>
          pins.tool !== '1.0' ? 'The fixture needs tool 1.0.' : payload && typeof payload.greeting !== 'string' ? 'The fixture needs a greeting.' : null,
        tools: async (pins, env) => {
          const { stdout } = await host.exec('/usr/bin/env', [], { timeoutMs: 10000 });
          writeFileSync(EXEC_ENV, stdout + 'MODULE_TICKET=' + (process.env.STIM_ACCESS_TICKET ?? '') + '\\n');
          return env.FIXTURE_TOOL_MISSING ? [{ reason: 'no fixture tool ' + pins.tool, commands: ['install-fixture-tool ' + pins.tool] }] : [];
        },
        source: () => ({ dir: TOOLS, commit: TOOLS_COMMIT }),
        env: ({ env, payload, source, sibling }) => ({
          ...env,
          FIXTURE_GREETING: payload.greeting,
          FIXTURE_SOURCE: source ?? 'none',
          FIXTURE_SIBLING: sibling ?? 'none',
        }),
      },
    },
  };
}
`;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'stim-plugin-offload-')));
  loads = join(root, 'loads.txt');
  execEnv = join(root, 'exec-env.txt');
  tools = join(root, 'machine', 'tools');
  write(join(tools, 'bin', 'tool'), '');
  git(tools, 'init', '-q');
  git(tools, 'add', '.');
  git(tools, 'commit', '-q', '-m', 'tools');
  commit = git(tools, 'rev-parse', 'HEAD');
  fixture.dir = join(root, 'plugin');
  write(
    join(fixture.dir, 'package.json'),
    JSON.stringify({
      name: '@stim-cli/plugin-fixture',
      version: '1.2.3',
      stimPlugin: {
        kinds: { project: 2 },
        project: { id: 'fixture', name: 'Fixture', markers: [MARKER], module: 'plugin.mjs', targets: { ios: {} } },
      },
    }),
  );
  write(
    join(fixture.dir, 'plugin.mjs'),
    MODULE.replace('LOADS', JSON.stringify(loads))
      .replace('EXEC_ENV', JSON.stringify(execEnv))
      .replace('TOOLS_COMMIT', JSON.stringify(commit))
      .replace('TOOLS', JSON.stringify(tools)),
  );
  Object.assign(process.env, { STIM_HOME: join(root, 'stim-home'), STIM_ACCESS_TICKET: 'secret-ticket' });
});

afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  if (stdin) Object.defineProperty(process, 'stdin', stdin);
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

const PLUGIN: NonNullable<BuildStartParams['plugin']> = {
  id: 'fixture',
  package: '@stim-cli/plugin-fixture',
  version: '1.2.3',
  pins: PINS,
  payload: { greeting: 'client-value' },
  checkout: { name: 'shop-app', sibling: null },
};

/** Runs the worker's build mode on `files`, as stim-server hands it a synced manifest. */
async function build(
  files: Record<string, string>,
  plugin: object = PLUGIN,
  {
    configuration = null,
    scheme = null,
    pluginInstall,
  }: { configuration?: string | null; scheme?: string | null; pluginInstall?: string } = {},
): Promise<{ result: Record<string, unknown>; area: string }> {
  const client = join(root, 'client');
  const blobs = join(root, 'blobs');
  rmSync(client, { recursive: true, force: true });
  for (const [path, text] of Object.entries(files))
    write(join(client, path), text, path.endsWith('.sh') ? 0o755 : 0o644);
  git(client, 'init', '-q');
  git(client, 'add', '.');
  const manifest = await sourceManifest(client);
  for (const { path, sha256 } of manifest)
    write(join(blobs, sha256.slice(0, 2), sha256), readFileSync(join(client, path), 'utf8'));
  const area = join(root, 'area');
  mkdirSync(area, { recursive: true });
  const job = {
    job: '0badc0de-job',
    area,
    blobs,
    manifest,
    platform: 'ios',
    macos: null,
    swiftpmCache: join(root, 'swiftpm'),
    project: '',
    isExpo: false,
    configuration,
    scheme,
    runtime: null,
    android: null,
    expectedFingerprint: manifestDigest(manifest),
    plugin,
    ...(pluginInstall === undefined ? {} : { pluginInstall }),
    optimizations: null,
    compat: 6,
  };
  Object.defineProperty(process, 'stdin', {
    value: Readable.from([Buffer.from(JSON.stringify(job))]),
    configurable: true,
  });
  const lines: string[] = [];
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    lines.push(String(chunk));
    return true;
  });
  await runOffloadWorker('build');
  return { result: lines.map((line) => JSON.parse(line)).find((each) => each.type === 'result'), area };
}

const seen = (path: string) =>
  Object.fromEntries(
    readFileSync(path, 'utf8')
      .split('\n')
      .filter((line) => line.includes('='))
      .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  );

test('a build machine with no plugins setting builds a shipped plugin from its own Stim build, with the selected build, the payload, its second checkout and no access ticket', async () => {
  const { result, area } = await build(
    { [MARKER]: '', 'build.sh': BUILD },
    { ...PLUGIN, checkout: { name: 'shop-app', sibling: '../tools' }, arch: 'arm64' },
    { configuration: 'Staging', scheme: 'Staging' },
  );

  expect(existsSync(join(root, 'stim-home', 'config.json'))).toBe(false);
  expect(result).toMatchObject({ ok: false, code: 'fixture-build-failed', message: 'error: fixture failed' });
  const placed = join(realpathSync(area), 'checkout', 'tools');
  expect(git(placed, 'rev-parse', 'HEAD')).toBe(commit);
  const env = seen(join(area, 'checkout', 'shop-app', 'env-seen.txt'));
  expect(env).toMatchObject({
    FIXTURE_GREETING: 'client-value',
    FIXTURE_SOURCE: tools,
    FIXTURE_SIBLING: placed,
    FIXTURE_SIM: 'none',
    FIXTURE_SCHEME: 'Staging',
    FIXTURE_CONFIGURATION: 'Staging',
    FIXTURE_ARCH: 'arm64',
  });
  expect(env).not.toHaveProperty('STIM_ACCESS_TICKET');
  expect(seen(execEnv)).not.toHaveProperty('STIM_ACCESS_TICKET');
  expect(seen(execEnv)).toMatchObject({ MODULE_TICKET: '' });
});

test.each(['fixture', 'f'.repeat(40)])(
  'a shipped plugin app that needs a simulator builds next to a probe under the stim-build- prefix, deleted after: %s',
  async (id) => {
    const manifest = JSON.parse(readFileSync(join(fixture.dir, 'package.json'), 'utf8'));
    manifest.stimPlugin.project.id = id;
    write(join(fixture.dir, 'package.json'), JSON.stringify(manifest));
    vi.mocked(teardownOwnedIosSim).mockClear();
    const { result, area } = await build({ [MARKER]: '', 'build.sh': BUILD, 'modules.json': '[]' }, { ...PLUGIN, id });

    expect(result).toMatchObject({ ok: false, code: `${id}-build-failed` });
    const label = vi.mocked(createOwnedIosSim).mock.calls.at(-1)?.[0] ?? '';
    expect(label).toBe(`build-${id}-0badc0de`);
    expect(ownedSimName(label, { model: 'iPhone 17 Pro', runtime: '26.0' })).toMatch(/^stim-(?:build|exact)-/);
    expect(seen(join(area, 'checkout', 'shop-app', 'env-seen.txt'))).toMatchObject({ FIXTURE_SIM: 'PROBE-SIM' });
    expect(vi.mocked(teardownOwnedIosSim).mock.calls).toEqual([['PROBE-SIM', { del: true }]]);
  },
);

test("a shipped plugin's build program runs in the worker's own process group, which the host's cleanup covers", async () => {
  const { result, area } = await build({
    [MARKER]: '',
    'build.sh': "#!/bin/sh\nps -o pgid= -p $$ | tr -d ' ' > pgid.txt\nexit 3\n",
  });

  expect(result).toMatchObject({ ok: false, code: 'fixture-build-failed' });
  const own = execFileSync('ps', ['-o', 'pgid=', '-p', String(process.pid)], { encoding: 'utf8' }).trim();
  expect(readFileSync(join(area, 'checkout', 'shop-app', 'pgid.txt'), 'utf8').trim()).toBe(own);
});

test('a shipped plugin build whose compiler cleanup is unverified does not report a settled failure', async () => {
  vi.mocked(runPluginIosBuild).mockRejectedValueOnce(
    Object.assign(new Error('compiler cleanup unverified'), { reportCleanup: true }),
  );
  const { result } = await build({ [MARKER]: '', 'build.sh': BUILD });

  expect(result).toMatchObject({ ok: false, fingerprintSettled: false });
  expect(result).not.toMatchObject({ code: 'fixture-build-failed' });
});

test('a shipped plugin whose offload declares only plan and check builds with the defaults of the other members', async () => {
  write(
    join(fixture.dir, 'plugin.mjs'),
    `import { join } from 'node:path';
export const createProjectPlugin = () => ({
  ios: {
    build: ({ root, env }) => ({ argv: [join(root, 'build.sh')], env }),
    result: ({ lines }) => ({ app: null, diagnostics: lines.filter((line) => line.startsWith('error: ')) }),
    offload: { plan: () => ({ unsupported: 'unused on the machine' }), check: () => null },
  },
});
`,
  );
  process.env.MACHINE_VALUE = 'from-the-machine';
  const { result, area } = await build({ [MARKER]: '', 'build.sh': BUILD });

  expect(result).toMatchObject({ ok: false, code: 'fixture-build-failed', message: 'error: fixture failed' });
  expect(seen(join(area, 'checkout', 'shop-app', 'env-seen.txt'))).toMatchObject({ MACHINE_VALUE: 'from-the-machine' });
  expect(
    (
      await build(
        { [MARKER]: '', 'build.sh': BUILD },
        { ...PLUGIN, checkout: { name: 'shop-app', sibling: '../tools' } },
      )
    ).result,
  ).toMatchObject({ ok: false, code: 'fixture-tools', message: expect.stringContaining('gives none of this machine') });
});

test.each([
  ['a plugin this Stim build does not ship', { [MARKER]: '' }, { ...PLUGIN, id: 'other' }, 'unsupported-provider'],
  ['another version of the shipped plugin', { [MARKER]: '' }, { ...PLUGIN, version: '9.9.9' }, 'unsupported-provider'],
  [
    'another package with the id and version of the shipped plugin',
    { [MARKER]: '' },
    { ...PLUGIN, package: 'stim-plugin-fixture' },
    'unsupported-provider',
  ],
  ['a project without the plugin markers', { 'build.sh': BUILD }, PLUGIN, 'provider-mismatch'],
  [
    'a React Native project folder',
    { [MARKER]: '', 'package.json': JSON.stringify({ dependencies: { 'react-native': '0.80.0' } }) },
    PLUGIN,
    'provider-mismatch',
  ],
])('a build machine refuses %s without loading any plugin code', async (_, files, plugin, code) => {
  const { result } = await build(files, plugin);

  expect(result).toMatchObject({ ok: false, code });
  expect(existsSync(loads)).toBe(false);
});

const WORKER = `if (process.argv[2] !== 'build')
  console.log(JSON.stringify({ stimBuild: 'b1', arch: 'arm64', xcode: 'Xcode 27', simulatorSdk: '27', runtimes: ['iOS-27-0'] }));
`;

test("a build machine's offer reports what it lacks of a shipped plugin's toolchain, and its start refuses what the plugin refuses", async () => {
  const worker = join(root, 'worker.mjs');
  writeFileSync(worker, WORKER);
  const host = new BuildHost({
    worker,
    env: { ...process.env, FIXTURE_TOOL_MISSING: '1' },
    limits: { minFreeBytes: 0 },
  });
  const offer = (plugin: object) => host.offer('client', { repo: 'repo', plugin });
  const session = host.session('client', { OPEN: 1, readyState: 1, bufferedAmount: 0, send: () => {} }, () => {});
  const launch = vi.spyOn(host, 'launch').mockResolvedValue({ error: { code: 'build-refused', message: 'launched' } });
  try {
    const { payload: _payload, checkout: _checkout, ...pins } = PLUGIN;
    expect(await offer(pins)).toMatchObject({
      result: { plugin: { missing: [{ reason: 'no fixture tool 1.0', commands: ['install-fixture-tool 1.0'] }] } },
    });
    expect(seen(execEnv)).not.toHaveProperty('STIM_ACCESS_TICKET');
    expect(seen(execEnv)).toMatchObject({ MODULE_TICKET: '' });
    expect(await offer({ ...pins, pins: { tool: '2.0' } })).toEqual({
      error: { code: 'bad-request', message: 'The fixture needs tool 1.0.' },
    });
    expect(await offer({ ...pins, version: '9.9.9' })).toMatchObject({ error: { code: 'bad-request' } });

    session.sync({ repo: 'repo', files: [], done: true });
    const start = (plugin: object) =>
      session.start({
        repo: 'repo',
        project: '',
        platform: 'ios',
        runtime: 'iOS-27-0',
        stimBuild: 'b1',
        compat: 6,
        fingerprint: 'a'.repeat(64),
        plugin,
      });
    expect(await start({ ...PLUGIN, payload: { greeting: 1 } })).toEqual({
      error: { code: 'bad-request', message: 'The fixture needs a greeting.' },
    });
    expect(await start({ ...PLUGIN, arch: 'armv7' })).toMatchObject({ error: { code: 'bad-request' } });
    expect(launch).not.toHaveBeenCalled();
    expect(await start({ ...PLUGIN, arch: 'x86_64' })).toMatchObject({ error: { message: 'launched' } });
    expect(launch.mock.calls[0]?.[0].job.plugin).toEqual({ ...PLUGIN, arch: 'x86_64' });
  } finally {
    launch.mockRestore();
    session.close();
    await host.close();
  }
});

function doctorContext(at: string): DoctorContext {
  return {
    root: at,
    options: { platform: 'ios', remoteEnv: { FIXTURE_GREETING: 'from-doctor' } },
    settings: {},
    optimizations: null,
    platforms: ['ios'],
    repoRoot: null,
  };
}

function artifactContext(at: string): IosArtifactContext {
  return {
    root: at,
    operation: { ...processContext(at), env: { FIXTURE_GREETING: 'from-client' } },
    logFile: join(at, 'build.log'),
    configuration: 'Staging',
    buildScheme: 'Staging',
    target: {
      udid: null,
      destination: null,
      sdk: 'iphonesimulator',
      arch: 'arm64',
      keyArch: null,
      offloadRuntime: () => 'iOS-27-0',
      offloadRefusal: null,
    },
    device: null,
    optimizations: resolveOptimizations({}, {}).ios,
    cache: { read: false, write: false, remote: false },
    phase: () => {},
    note: () => {},
    logWriter: () => ({
      file: join(at, 'build.ndjson'),
      write: () => true,
      close: () => ({ file: join(at, 'build.ndjson'), written: 0, dropped: 0, lastError: null }),
      written: 0,
      dropped: 0,
      lastError: null,
    }),
    estimates: () => ({ coldBuildMs: null, podsMs: null }),
    step: () => {},
    setPodsMs: () => {},
  };
}

/** What a client plans for the fixture app with `entry` in its `plugins` setting: doctor's targets and a run's offload. */
async function clientOffload(entry: string) {
  write(join(root, 'stim-home', 'config.json'), JSON.stringify({ plugins: [entry] }));
  const app = join(root, 'app');
  write(join(app, MARKER), '');
  const [doctor] = await projectRegistry.selectDoctor(app, 'ios').load();
  if (!doctor) throw new Error('no doctor for the fixture project');
  const context = doctorContext(app);
  await doctor.inspect(context);
  const targets = doctor.offloadTargets?.(context, async () => null) ?? null;
  const selected = projectRegistry.selectIos(app);
  if (!('load' in selected)) throw new Error(selected.problem.message);
  return withIosOperationScope(processContext(app), async (scope) => {
    const offload = (await selected.load({}, scope)).artifact(artifactContext(app)).offload;
    if (!offload) throw new Error('the plugin recipe has no offload');
    const planned = await offload.context();
    return {
      targets: targets && (await targets()).map((target) => target.platform === 'ios' && target.plugin),
      planned,
      request: () => offload.request('iOS-27-0'),
    };
  });
}

const installed = () => installPlugin(join(root, 'stim-home'), fixture.dir, 'stim-plugin-fixture', '1.2.3');

test('a client sends the build of a plugin shipped with Stim to a build machine with the selected build and the pins, payload and checkout it plans', async () => {
  const { targets, planned, request } = await clientOffload('fixture');

  expect(targets).toEqual([{ id: 'fixture', package: '@stim-cli/plugin-fixture', version: '1.2.3', pins: PINS }]);
  expect(planned).toEqual({ runtime: 'iOS-27-0', unsupported: null });
  expect(request()).toMatchObject({
    configuration: 'Staging',
    scheme: 'Staging',
    plugin: {
      id: 'fixture',
      version: '1.2.3',
      pins: PINS,
      payload: { greeting: 'from-client' },
      checkout: { name: 'shop-app', sibling: null },
      arch: 'arm64',
    },
  });
});

test.each([
  ['shipped with Stim keeps its code', () => 'fixture', { code: 'fixture-tools' }],
  ['installed with stim plugin add keeps its code', installed, { code: 'fixture-tools' }],
  ['loaded from a directory has its code dropped', () => fixture.dir, {}],
])('a doctor finding of the plugin %s', async (_, entry, code) => {
  write(join(root, 'stim-home', 'config.json'), JSON.stringify({ plugins: [entry()] }));
  const app = join(root, 'app');
  write(join(app, MARKER), '');
  const [doctor] = await projectRegistry.selectDoctor(app, 'ios').load();

  expect(await doctor?.inspect(doctorContext(app))).toStrictEqual([
    { ...code, level: 'cost', title: 'No fixture tool', detail: 'missing', fix: null },
  ]);
});

test('a top-level doctor past its limit is reported once, and a new worker still runs ios.doctor and plans the build machine build', async () => {
  const source = readFileSync(join(fixture.dir, 'plugin.mjs'), 'utf8');
  write(
    join(fixture.dir, 'plugin.mjs'),
    source.replace('  return {\n    ios: {', '  return {\n    doctor: () => new Promise(() => {}),\n    ios: {'),
  );
  kit.memberTimeoutMs = 750;
  onTestFinished(() => {
    kit.memberTimeoutMs = undefined;
  });
  write(join(root, 'stim-home', 'config.json'), JSON.stringify({ plugins: ['fixture'] }));
  const app = join(root, 'app');
  write(join(app, MARKER), '');
  const [doctor] = await projectRegistry.selectDoctor(app, 'ios').load();
  const context = doctorContext(app);

  const findings = await doctor?.inspect(context);
  expect(JSON.stringify(findings)).not.toContain('top.doctor');
  expect(findings).toEqual([
    {
      level: 'cost',
      title: 'A project plugin failed its doctor check',
      detail: expect.stringMatching(/: its doctor\(\) failed: the call did not finish within 750ms\.$/),
      fix: null,
    },
    { code: 'fixture-tools', level: 'cost', title: 'No fixture tool', detail: 'missing', fix: null },
  ]);
  const targets = doctor?.offloadTargets?.(context, async () => null);
  expect(targets && (await targets()).map((target) => target.platform === 'ios' && target.plugin)).toEqual([
    { id: 'fixture', package: '@stim-cli/plugin-fixture', version: '1.2.3', pins: PINS },
  ]);
  expect(readFileSync(loads, 'utf8')).toBe('loaded\nloaded\n');
});

test('a client keeps the build of a plugin loaded from a directory on this machine and probes no build machine', async () => {
  const { targets, planned } = await clientOffload(fixture.dir);

  expect(targets).toBeNull();
  expect(planned).toEqual({
    runtime: 'iOS-27-0',
    unsupported: 'a build machine never builds a plugin loaded from a directory',
  });
});

test('a client sends the build of a plugin installed with stim plugin add to a build machine with its package, version and integrity', async () => {
  const { targets, planned, request } = await clientOffload(installed());

  expect(targets).toEqual([{ ...INSTALLED_PINS, pins: PINS }]);
  expect(planned).toEqual({ runtime: 'iOS-27-0', unsupported: null });
  expect(request()).toMatchObject({ plugin: { ...INSTALLED_PINS, pins: PINS, payload: { greeting: 'from-client' } } });
});

const INSTALLED_PINS = {
  id: 'fixture',
  package: 'stim-plugin-fixture',
  version: '1.2.3',
  integrity: 'sha512-stim-plugin-fixture@1.2.3',
};
const INSTALLED: NonNullable<BuildStartParams['plugin']> = { ...PLUGIN, ...INSTALLED_PINS };
const machineHome = () => join(root, 'stim-home');
const installDir = (version = '1.2.3') => join(machineHome(), 'plugins', `stim-plugin-fixture@${version}`);

/** A build host on a machine whose `plugins` setting holds `entries`, with an offer and a start of `plugin` on it. */
async function onMachine(
  entries: string[],
  use: (machine: {
    offer: (plugin?: object) => ReturnType<BuildHost['offer']>;
    start: (plugin: object, extra?: object) => Promise<unknown>;
    launched: () => Record<string, unknown> | undefined;
  }) => Promise<void>,
): Promise<void> {
  write(join(machineHome(), 'config.json'), JSON.stringify({ plugins: entries }));
  const worker = join(root, 'worker.mjs');
  writeFileSync(worker, WORKER);
  const host = new BuildHost({ worker, env: process.env, limits: { minFreeBytes: 0 } });
  const session = host.session('client', { OPEN: 1, readyState: 1, bufferedAmount: 0, send: () => {} }, () => {});
  const launch = vi.spyOn(host, 'launch').mockResolvedValue({ error: { code: 'build-refused', message: 'launched' } });
  try {
    session.sync({ repo: 'repo', files: [], done: true });
    await use({
      offer: (plugin = INSTALLED_PINS) => host.offer('client', { repo: 'repo', plugin: { ...plugin, pins: PINS } }),
      start: (plugin, extra = {}) =>
        session.start({
          repo: 'repo',
          project: '',
          platform: 'ios',
          runtime: 'iOS-27-0',
          stimBuild: 'b1',
          compat: 6,
          fingerprint: 'a'.repeat(64),
          plugin,
          ...extra,
        }),
      launched: () => launch.mock.calls.at(-1)?.[0].job,
    });
  } finally {
    launch.mockRestore();
    session.close();
    await host.close();
  }
}

test("a build machine with the owner's install of the client's version checks the request with it and hands the build its own install folder", async () => {
  await onMachine([installed()], async ({ offer, start, launched }) => {
    expect(await offer()).toMatchObject({ result: { plugin: { missing: [] } } });
    expect(readFileSync(loads, 'utf8')).toBe('loaded\n');
    expect(
      await start({ ...INSTALLED, pluginInstall: join(root, 'elsewhere') }, { pluginInstall: '/elsewhere' }),
    ).toMatchObject({
      error: { message: 'launched' },
    });
    expect(launched()).toMatchObject({ plugin: INSTALLED, pluginInstall: installDir() });
  });
});

test("a build of an install runs on the job's own copy of it, which outlives a remove of the install and goes with the job", async () => {
  const release = join(root, 'release');
  const record = join(root, 'job.json');
  const holder = join(root, 'holder.mjs');
  writeFileSync(
    holder,
    `import { existsSync, writeFileSync } from 'node:fs';
if (process.argv[2] !== 'build')
  console.log(JSON.stringify({ stimBuild: 'b1', arch: 'arm64', xcode: 'Xcode 27', simulatorSdk: '27', runtimes: ['iOS-27-0'] }));
else {
  let input = '';
  process.stdin.on('data', (chunk) => (input += chunk));
  process.stdin.on('end', () => writeFileSync(${JSON.stringify(record)}, input));
  setInterval(() => {
    if (!existsSync(${JSON.stringify(release)})) return;
    const line = JSON.stringify({ type: 'result', ok: false, code: 'fixture-ended', message: 'ended', fingerprintSettled: true });
    process.stdout.write(line + '\\n', () => process.exit(0));
  }, 20);
}
`,
  );
  write(join(machineHome(), 'config.json'), JSON.stringify({ plugins: [installed()] }));
  setWritable(installDir(), false);
  const host = new BuildHost({ worker: holder, env: process.env, limits: { minFreeBytes: 0 } });
  const session = host.session('client', { OPEN: 1, readyState: 1, bufferedAmount: 0, send: () => {} }, () => {});
  const launch = vi.spyOn(host, 'launch');
  try {
    session.sync({ repo: 'repo', files: [], done: true });
    await session.start({
      repo: 'repo',
      project: '',
      platform: 'ios',
      runtime: 'iOS-27-0',
      stimBuild: 'b1',
      compat: 6,
      fingerprint: 'a'.repeat(64),
      plugin: INSTALLED,
    });
    const job = await launch.mock.results[0]?.value;
    if (!job || !('child' in job)) throw new Error(`no job: ${JSON.stringify(job)}`);
    await vi.waitFor(() => expect(existsSync(record)).toBe(true));
    const { pluginInstall, fingerprintTemp } = JSON.parse(readFileSync(record, 'utf8'));
    expect(pluginInstall).toBe(join(fingerprintTemp, 'plugin'));
    const snapshot = readFileSync(join(pluginInstall, 'install.json'), 'utf8');
    expect(JSON.parse(snapshot)).toMatchObject({ package: 'stim-plugin-fixture', version: '1.2.3' });

    expect(await removePlugin('stim-plugin-fixture@1.2.3')).toMatchObject({ installs: [installDir()] });
    expect(existsSync(installDir())).toBe(false);
    expect(readFileSync(join(pluginInstall, 'install.json'), 'utf8')).toBe(snapshot);
    expect(existsSync(join(pluginInstall, 'node_modules', 'stim-plugin-fixture', 'plugin.mjs'))).toBe(true);

    const exited = new Promise((done) => job.child.once('exit', done));
    writeFileSync(release, '');
    await exited;
    await vi.waitFor(() => expect(existsSync(fingerprintTemp)).toBe(false));
  } finally {
    launch.mockRestore();
    session.close();
    await host.close();
  }
});

test('a build whose install changes before the job copies it is refused, leaves no job folder and frees the repository', async () => {
  const worker = join(root, 'ender.mjs');
  writeFileSync(
    worker,
    `if (process.argv[2] !== 'build')
  console.log(JSON.stringify({ stimBuild: 'b1', arch: 'arm64', xcode: 'Xcode 27', simulatorSdk: '27', runtimes: ['iOS-27-0'] }));
else {
  const line = JSON.stringify({ type: 'result', ok: false, code: 'fixture-ended', message: 'ended', fingerprintSettled: true });
  process.stdout.write(line + '\\n', () => process.exit(0));
}
`,
  );
  write(join(machineHome(), 'config.json'), JSON.stringify({ plugins: [installed()] }));
  const host = new BuildHost({ worker, env: process.env, limits: { minFreeBytes: 0 } });
  const session = host.session('client', { OPEN: 1, readyState: 1, bufferedAmount: 0, send: () => {} }, () => {});
  const launch = host.launch.bind(host);
  const record = join(installDir(), 'install.json');
  const kept = readFileSync(record, 'utf8');
  vi.spyOn(host, 'launch').mockImplementationOnce(async (options) => {
    writeFileSync(record, kept.replace(INSTALLED_PINS.integrity, 'sha512-other'));
    return launch(options);
  });
  const start = () =>
    session.start({
      repo: 'repo',
      project: '',
      platform: 'ios',
      runtime: 'iOS-27-0',
      stimBuild: 'b1',
      compat: 6,
      fingerprint: 'a'.repeat(64),
      plugin: INSTALLED,
    });
  const jobFolders = () =>
    readdirSync(machineHome(), { recursive: true }).filter((path) => /fingerprint-work[\\/]./.test(String(path)));
  try {
    session.sync({ repo: 'repo', files: [], done: true });
    expect(await start()).toEqual({
      error: {
        code: 'build-refused',
        message:
          'This machine cannot start the build: the install of stim-plugin-fixture@1.2.3 changed before this build copied it; retry the build.',
      },
    });
    expect(jobFolders()).toEqual([]);

    writeFileSync(record, kept);
    expect(await start()).toMatchObject({ result: { job: expect.any(String) } });
  } finally {
    vi.restoreAllMocks();
    session.close();
    await host.close();
  }
});

test('a build of an install while the plugin store is busy is turned away for capacity, so the client moves on', async () => {
  write(join(machineHome(), 'config.json'), JSON.stringify({ plugins: [installed()] }));
  const worker = join(root, 'worker.mjs');
  writeFileSync(worker, WORKER);
  const host = new BuildHost({ worker, env: process.env, limits: { minFreeBytes: 0 } });
  const session = host.session('client', { OPEN: 1, readyState: 1, bufferedAmount: 0, send: () => {} }, () => {});
  try {
    session.sync({ repo: 'repo', files: [], done: true });
    const answer = await withWorkspaceProcessLock(
      configDir(),
      'plugins',
      () =>
        session.start({
          repo: 'repo',
          project: '',
          platform: 'ios',
          runtime: 'iOS-27-0',
          stimBuild: 'b1',
          compat: 6,
          fingerprint: 'a'.repeat(64),
          plugin: INSTALLED,
        }),
      { external: true },
    );
    expect(answer).toEqual({
      error: {
        code: 'build-busy',
        message: 'This machine is changing its plugins; retry the build.',
        reason: 'capacity',
      },
    });
    expect(
      readdirSync(machineHome(), { recursive: true }).filter((path) => /fingerprint-work[\\/]./.test(String(path))),
    ).toEqual([]);
  } finally {
    session.close();
    await host.close();
  }
}, 30_000);

const ADD = 'stim plugin add stim-plugin-fixture@1.2.3';
const ADD_FIX = 'add stim-plugin-fixture 1.2.3';

test.each([
  ['no install of the package', () => [], 'has no plugin stim-plugin-fixture 1.2.3', ADD_FIX, [ADD]],
  [
    'the package at another version',
    () => [installPlugin(machineHome(), fixture.dir, 'stim-plugin-fixture', '1.0.0')],
    'has stim-plugin-fixture 1.0.0, not 1.2.3',
    ADD_FIX,
    [ADD],
  ],
  [
    'a directory of the same package and version, which serves the project',
    () => {
      const elsewhere = join(root, 'elsewhere');
      installPlugin(elsewhere, fixture.dir, 'stim-plugin-fixture', '1.2.3');
      return [join(elsewhere, 'plugins', 'stim-plugin-fixture@1.2.3', 'node_modules', 'stim-plugin-fixture')];
    },
    'has a plugin directory in plugins that serves the fixture project',
    'take the directory serving the fixture project out of plugins (stim plugin list names it), then add stim-plugin-fixture 1.2.3',
    [ADD],
  ],
  [
    'another package listed first that serves the project',
    () => [installPlugin(machineHome(), fixture.dir, 'other-fixture', '2.0.0'), installed()],
    'has other-fixture@2.0.0 in plugins, which serves the fixture project',
    'remove other-fixture@2.0.0, then add stim-plugin-fixture 1.2.3',
    ['stim plugin remove other-fixture@2.0.0', ADD],
  ],
  [
    'a damaged install of the same version',
    () => {
      const entry = installed();
      write(join(installDir(), 'package-lock.json'), JSON.stringify({ packages: {} }));
      return [entry];
    },
    'has no usable install of stim-plugin-fixture 1.2.3',
    ADD_FIX,
    [ADD],
  ],
  [
    'an install of the same version from another tarball beside another package that serves the project',
    () => {
      const other = installPlugin(machineHome(), fixture.dir, 'other-fixture', '2.0.0');
      const entry = installed();
      for (const file of ['install.json', 'package-lock.json'])
        write(
          join(installDir(), file),
          readFileSync(join(installDir(), file), 'utf8').replace(INSTALLED_PINS.integrity, 'sha512-other'),
        );
      return [other, entry];
    },
    "has stim-plugin-fixture 1.2.3 with another lockfile integrity than the client's",
    "check that the npm registry it installs from is the client's, which serves stim-plugin-fixture 1.2.3 with sha512-stim-plugin-fixture@1.2.3",
    ['npm view stim-plugin-fixture@1.2.3 dist.integrity'],
  ],
  [
    'an install of the same version from another tarball',
    () => {
      const entry = installed();
      for (const file of ['install.json', 'package-lock.json'])
        write(
          join(installDir(), file),
          readFileSync(join(installDir(), file), 'utf8').replace(INSTALLED_PINS.integrity, 'sha512-other'),
        );
      return [entry];
    },
    "has stim-plugin-fixture 1.2.3 with another lockfile integrity than the client's",
    "check that the npm registry it installs from is the client's, which serves stim-plugin-fixture 1.2.3 with sha512-stim-plugin-fixture@1.2.3",
    ['npm view stim-plugin-fixture@1.2.3 dist.integrity'],
  ],
])(
  'a build machine with %s answers the offer with its remedy, refuses the start and loads no plugin code',
  async (_, entries, reason, fix, commands) => {
    await onMachine(entries(), async ({ offer, start, launched }) => {
      const answer = await offer();
      if (!('result' in answer)) throw new Error(answer.error.message);
      expect(answer.result.plugin).toEqual({ missing: [{ reason, fix, commands }] });
      expect(await start(INSTALLED)).toEqual({
        error: {
          code: 'build-refused',
          message: `This machine ${reason}; its owner should ${fix}: ${commands.join(' && ')}.`,
        },
      });
      expect(launched()).toBeUndefined();
      expect(existsSync(loads)).toBe(false);
    });
  },
);

test('a build machine answers a request without integrity with the plugin its Stim build ships, even beside an install of the same package', async () => {
  const entry = installPlugin(machineHome(), fixture.dir, '@stim-cli/plugin-fixture', '1.2.3');
  write(
    join(
      machineHome(),
      'plugins',
      '@stim-cli+plugin-fixture@1.2.3',
      'node_modules',
      '@stim-cli',
      'plugin-fixture',
      'plugin.mjs',
    ),
    "throw new Error('the installed copy loaded');\n",
  );
  await onMachine([entry], async ({ offer, start, launched }) => {
    const { payload: _payload, checkout: _checkout, ...pins } = PLUGIN;
    expect(await offer(pins)).toMatchObject({ result: { plugin: { missing: [] } } });
    expect(readFileSync(loads, 'utf8')).toBe('loaded\n');
    expect(await start(PLUGIN)).toMatchObject({ error: { message: 'launched' } });
    expect(launched()).not.toHaveProperty('pluginInstall');
  });
});

test("a build child loads the job's copy of the install its job host found, and builds nothing without it", async () => {
  installed();
  const snapshot = join(root, 'fingerprint-work', 'job', 'plugin');
  cpSync(installDir(), snapshot, { recursive: true });
  rmSync(installDir(), { recursive: true });
  process.env.STIM_HOME = join(root, 'area-home');

  const { result } = await build({ [MARKER]: '', 'build.sh': BUILD }, INSTALLED, { pluginInstall: snapshot });
  expect(result).toMatchObject({ ok: false, code: 'fixture-build-failed', message: 'error: fixture failed' });
  rmSync(loads, { force: true });
  expect((await build({ [MARKER]: '', 'build.sh': BUILD }, INSTALLED)).result).toMatchObject({
    ok: false,
    code: 'unsupported-provider',
  });
  expect(existsSync(loads)).toBe(false);
});

test.each([
  [
    'another integrity',
    () => {
      installed();
      write(
        join(installDir(), 'install.json'),
        readFileSync(join(installDir(), 'install.json'), 'utf8').replace(INSTALLED_PINS.integrity, 'sha512-other'),
      );
      return installDir();
    },
  ],
  [
    'another version',
    () => {
      installPlugin(machineHome(), fixture.dir, 'stim-plugin-fixture', '1.0.0');
      return installDir('1.0.0');
    },
  ],
  [
    'another package',
    () => {
      installPlugin(machineHome(), fixture.dir, 'other-fixture', '1.2.3');
      return join(machineHome(), 'plugins', 'other-fixture@1.2.3');
    },
  ],
  [
    'a damaged folder',
    () => {
      installed();
      write(join(installDir(), 'package-lock.json'), JSON.stringify({ packages: {} }));
      return installDir();
    },
  ],
])(
  'a build child refuses an install folder with %s, names the command that adds the version and loads no plugin code',
  async (_, folder) => {
    const pluginInstall = folder();
    process.env.STIM_HOME = join(root, 'area-home');

    expect((await build({ [MARKER]: '', 'build.sh': BUILD }, INSTALLED, { pluginInstall })).result).toMatchObject({
      ok: false,
      code: 'unsupported-provider',
      message:
        'This machine has no usable install of stim-plugin-fixture 1.2.3 for this build; its owner should add stim-plugin-fixture 1.2.3: stim plugin add stim-plugin-fixture@1.2.3.',
    });
    expect(existsSync(loads)).toBe(false);
  },
);
