import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import { processContext } from '../cli-operation.ts';
import { buildIosOperation } from '../commands/ios/build.ts';
import { readIosBuildPlan } from '../commands/ios/next-build.ts';
import { DEFAULT_DEPS } from '../commands/ios/dependencies.ts';
import { projectRegistry } from '../integrations/projects.ts';

let dir: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'stim-plugin-ios-')));
  process.env.STIM_HOME = join(dir, 'home');
  mkdirSync(process.env.STIM_HOME);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  delete process.env.STIM_HOME;
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const kit = vi.hoisted((): { timeoutMs: number | undefined } => ({ timeoutMs: undefined }));
vi.mock('../kit-host.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../kit-host.ts')>();
  return {
    ...actual,
    startKitWorker: (options: Parameters<typeof actual.startKitWorker>[0]) =>
      actual.startKitWorker({
        ...options,
        timeoutMs: kit.timeoutMs ?? options.timeoutMs,
        project: options.project && {
          ...options.project,
          memberTimeoutMs: kit.timeoutMs ?? options.project.memberTimeoutMs,
        },
      }),
  };
});

const ios = `{
  cacheIneligible: 'fixture',
  configurationProblem: () => null,
  bundleId: () => 'dev.stim.fixture',
  simulator: () => null,
  incremental: () => undefined,
  build: () => ({ argv: [process.execPath], env: {} }),
  result: () => ({ app: null, diagnostics: [] }),
  doctor: () => [],
}`;

function fixture(source: string): string {
  const plugin = join(dir, 'plugin');
  mkdirSync(plugin);
  writeFileSync(
    join(plugin, 'package.json'),
    JSON.stringify({
      name: 'fixture',
      stimPlugin: {
        kinds: { project: 2 },
        project: {
          id: 'fixture',
          name: 'Fixture',
          markers: ['fixture.marker'],
          module: 'plugin.mjs',
          targets: { ios: {} },
        },
      },
    }),
  );
  writeFileSync(join(plugin, 'plugin.mjs'), source);
  writeFileSync(join(process.env.STIM_HOME ?? '', 'config.json'), JSON.stringify({ plugins: [plugin] }));
  const root = join(dir, 'project');
  mkdirSync(root);
  writeFileSync(join(root, 'fixture.marker'), '');
  return root;
}

function plan(root: string, controller = new AbortController()) {
  return readIosBuildPlan(
    processContext(root, controller.signal),
    { remoteBuild: 'local' },
    {
      ...DEFAULT_DEPS,
      hostPlatform: () => 'darwin',
    },
  );
}

function hostChild(pidFile: string): string {
  return `
import { existsSync } from 'node:fs';
async function start(host) {
  void host.exec('/bin/sh', ['-c', ${JSON.stringify(`echo $$ > "${pidFile}"; exec sleep 300`)}], { timeoutMs: 600000 }).catch(() => {});
  while (!existsSync(${JSON.stringify(pidFile)})) await new Promise((resolve) => setTimeout(resolve, 20));
}`;
}

function childFixture(outcome: 'refused' | 'success' | 'cancelled') {
  const pidFile = join(dir, 'child.pid');
  const root = fixture(`${hostChild(pidFile)}
    export async function createProjectPlugin(host) {
      if ('${outcome}' === 'refused') {
        await start(host);
        throw new Error('gave up');
      }
      return { ios: {
        ...${ios},
        bundleId: async () => {
          await start(host);
          if ('${outcome}' === 'cancelled') await new Promise(() => {});
          return 'dev.stim.fixture';
        },
      } };
    }
  `);
  return { root, pidFile };
}

function expectChildGone(pidFile: string) {
  const pid = Number(readFileSync(pidFile, 'utf8').trim());
  expect(alive(pid)).toBe(false);
}

test.skipIf(process.platform === 'win32')('the plan drains parent-owned exec on success', async () => {
  const { root, pidFile } = childFixture('success');
  expect(await plan(root)).toMatchObject({ platform: 'ios', bundleId: 'dev.stim.fixture' });
  expectChildGone(pidFile);
});

test.skipIf(process.platform === 'win32')('the plan drains parent-owned exec on a refused load', async () => {
  const { root, pidFile } = childFixture('refused');
  await expect(plan(root)).rejects.toMatchObject({
    code: 'STIM_NO_PROJECT',
    message: expect.stringContaining('createProjectPlugin() failed: gave up'),
  });
  expectChildGone(pidFile);
});

test.skipIf(process.platform === 'win32')('the plan drains parent-owned exec on cancellation', async () => {
  const { root, pidFile } = childFixture('cancelled');
  const controller = new AbortController();
  const planning = plan(root, controller);
  async function cancelAtSpawn() {
    try {
      await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true));
    } finally {
      controller.abort();
    }
  }
  await Promise.all([
    expect(planning).rejects.toMatchObject({
      code: 'STIM_NO_PROJECT',
      message: expect.stringContaining('operation was aborted'),
    }),
    cancelAtSpawn(),
  ]);
  expectChildGone(pidFile);
});

test.skipIf(process.platform === 'win32')('build-only drains parent-owned exec on a scheme refusal', async () => {
  const pidFile = join(dir, 'child.pid');
  const root = fixture(`${hostChild(pidFile)}
    export const createProjectPlugin = (host) => ({ ios: {
      ...${ios},
      configurationProblem: async () => {
        await start(host);
        return { message: 'no schemes', remedy: 'Drop --scheme.' };
      },
    } });
  `);
  await expect(
    buildIosOperation(processContext(root), root, { scheme: 'App', remoteBuild: 'local' }),
  ).rejects.toMatchObject({
    code: 'STIM_BAD_ARG',
    message: 'no schemes',
  });
  expectChildGone(pidFile);
});

test.skipIf(process.platform === 'win32')(
  'selected iOS doctor drains parent-owned exec before giving findings',
  async () => {
    const pidFile = join(dir, 'child.pid');
    const root = fixture(`${hostChild(pidFile)}
    export const createProjectPlugin = (host) => ({ ios: {
      ...${ios},
      doctor: async () => {
        await start(host);
        return [{ level: 'note', title: 'Fixture', detail: 'ready', fix: null }];
      },
    } });
  `);
    const [doctor] = await projectRegistry.selectDoctor(root, 'ios').load();
    expect(existsSync(pidFile)).toBe(false);
    expect(
      await doctor?.inspect({
        root,
        options: { platform: 'ios', operation: processContext(root) },
        settings: {},
        optimizations: null,
        platforms: ['ios'],
        repoRoot: null,
      }),
    ).toEqual([{ level: 'note', title: 'Fixture', detail: 'ready', fix: null }]);
    expectChildGone(pidFile);
  },
);

test.each([
  [
    'module import',
    `while (true) {}
export const createProjectPlugin = () => ({ ios: ${ios} });`,
    'module did not load',
  ],
  [
    'member call',
    `export const createProjectPlugin = () => ({ ios: { ...${ios}, bundleId: () => new Promise(() => {}) } });`,
    'bundleId() did not finish',
  ],
])('a hung %s leaves the parent event loop responsive and refuses the plan', async (_, source, message) => {
  const root = fixture(source);
  kit.timeoutMs = 750;
  try {
    await expect(plan(root)).rejects.toMatchObject({
      code: 'STIM_NO_PROJECT',
      message: expect.stringContaining(message),
    });
  } finally {
    kit.timeoutMs = undefined;
  }
});

test('plugin stdout reaches stderr without entering the plan output stream', async () => {
  const marker = 'stim-adapter-plugin-stdout';
  const stdout = vi.spyOn(process.stdout, 'write');
  const stderr = vi.spyOn(process.stderr, 'write');
  try {
    const root = fixture(`
      console.log('${marker}');
      setInterval(() => {}, 10_000);
      export const createProjectPlugin = () => ({ ios: ${ios} });
    `);
    expect(await plan(root)).toMatchObject({ bundleId: 'dev.stim.fixture' });
    expect(stderr.mock.calls.some(([chunk]) => String(chunk).includes(marker))).toBe(true);
    expect(stdout.mock.calls.some(([chunk]) => String(chunk).includes(marker))).toBe(false);
  } finally {
    stderr.mockRestore();
    stdout.mockRestore();
  }
});
