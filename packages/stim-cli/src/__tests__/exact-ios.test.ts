import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';

import { execFileSync } from 'node:child_process';
import { buildMachinesFile } from '@stim-cli/core/state';
import { buildIosOperation } from '../commands/ios/build.ts';
import { iosToolchainAsync } from '../engine/toolchain.ts';
import { getExecutor } from '../exec.ts';
import { processContext } from '../cli-operation.ts';
import { withIosOperationScope } from '../integrations/ios-operation-scope.ts';
import { projectRegistry } from '../integrations/projects.ts';
import { BuildConnection } from '../offload/client.ts';
import * as offloadClient from '../offload/client.ts';
import * as tailnet from '../offload/tailnet.ts';
import * as volumeBudget from '../stimd/passes/budget.ts';
import { writeConfigSetting } from '../workspace/config.ts';
import type { IosArtifactContext, IosProject } from '../integrations/ios-project.ts';
import { resolveOptimizations } from '../optimizations.ts';
import type { IosCommandOptions } from '../commands/ios/types.ts';
import { resolveSettings } from '../workspace/settings.ts';
import { testContext } from './_context.ts';
import { installKnownPlugin } from './_plugin-fixture.ts';

let root: string;
let home: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'stim-exact-')));
  home = mkdtempSync(join(tmpdir(), 'stim-exact-home-'));
  process.env.STIM_HOME = home;
  vi.stubEnv('RUSTC_WRAPPER', '');
  installKnownPlugin('exact');
  writeConfigSetting({ scope: 'machine' }, 'plugins', ['exact']);
  writeFileSync(join(root, 'exact.mjs'), '');
  writeFileSync(join(root, 'app.json'), '{}');
});

/** Runs `use` with the Exact app at `root` as the installed exact plugin serves it, in one iOS operation. */
function withExact<T>(use: (project: IosProject) => Promise<T>): Promise<T> {
  const selected = projectRegistry.selectIos(root);
  if (!('load' in selected)) throw new Error(selected.problem.message);
  return withIosOperationScope(processContext(root), async (scope) => use(await selected.load({}, scope)));
}

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
  delete process.env.STIM_HOME;
  vi.unstubAllEnvs();
});

function exactScript(body: string): void {
  const path = join(root, 'exact.mjs');
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

function context(
  configuration: string | null,
  booted: IosArtifactContext['target']['booted'] | null = async () => ({ ok: true, udid: 'SIM-1' }),
): IosArtifactContext {
  return {
    root,
    logFile: join(root, 'build.log'),
    configuration,
    target: {
      udid: null,
      destination: null,
      sdk: 'iphonesimulator',
      arch: null,
      keyArch: null,
      offloadRuntime: () => null,
      offloadRefusal: null,
      ...(booted ? { booted } : {}),
    },
    device: null,
    optimizations: resolveOptimizations({}, {}).ios,
    cache: { read: false, write: false, remote: false },
    phase: () => {},
    note: () => {},
    logWriter: () => ({
      file: join(root, 'build.ndjson'),
      write: () => true,
      close: () => ({ file: join(root, 'build.ndjson'), written: 0, dropped: 0, lastError: null }),
      written: 0,
      dropped: 0,
      lastError: null,
    }),
    estimates: () => ({ coldBuildMs: null, podsMs: null }),
    step: () => {},
    setPodsMs: () => {},
  };
}

const compile = (ctx: IosArtifactContext) => withExact((project) => project.artifact(ctx).compile());

test.skipIf(process.platform === 'win32')(
  'the installed Exact plugin uses host sccache for a local build',
  async () => {
    const sccache = join(root, 'sccache');
    writeFileSync(sccache, '#!/bin/sh\n[ "$1" = "--start-server" ]\n', { mode: 0o755 });
    exactScript('printf "%s\\n" "$RUSTC_WRAPPER" "$SCCACHE_DIR" > cache-env.txt\nexit 1');
    const ctx = context(null);
    const env = { ...process.env, PATH: `${root}${delimiter}${process.env.PATH}` };
    Reflect.deleteProperty(env, 'RUSTC_WRAPPER');
    ctx.operation = testContext({ env });
    await compile(ctx);
    expect(readFileSync(join(root, 'cache-env.txt'), 'utf8').trim().split('\n')).toEqual([
      sccache,
      join(home, 'cache', 'sccache.noindex'),
    ]);
  },
);

test.skipIf(process.platform !== 'darwin')(
  'installs the app Exact reports, building on the booted simulator',
  async () => {
    const app = join(root, 'target', 'Shop.app');
    mkdirSync(app, { recursive: true });
    writeFileSync(
      join(app, 'Info.plist'),
      '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.example.shop</string></dict></plist>',
    );
    exactScript(
      [
        'echo "Compiling exact-kernel v0.1.0"',
        `echo "host/apple: ${app} (cargo 3.8 s); built and signed, installed on nothing (--no-install) $EXACT_SIM $*"`,
        'echo "host/apple: no Metal toolchain, so no Canvas 2D GPU module"',
      ].join('\n'),
    );

    const result = await compile(context('Release'));

    expect(result).toMatchObject({ ok: true, appPath: app, bundleId: 'com.example.shop' });
  },
);

test.skipIf(process.platform === 'win32').each([
  ['Debug', 'SIM-1 ios --no-install'],
  ['Release', 'SIM-1 ios --no-install --release'],
])(
  'runs a %s build on the booted simulator and reports its last line when Exact prints no error',
  async (configuration, line) => {
    exactScript('echo "warning: a Contract lint"\necho "$EXACT_SIM $*"\nexit 1');

    const result = await compile(context(configuration));

    expect(result).toMatchObject({ ok: false, exitCode: 1, diagnostics: [{ message: line }] });
  },
);

test.skipIf(process.platform === 'win32')('reports error lines and a run that built no app', async () => {
  exactScript('echo "error: Cargo has no shop-apple target"\nexit 2');
  expect(await compile(context(null))).toMatchObject({
    ok: false,
    diagnostics: [{ message: 'error: Cargo has no shop-apple target' }],
  });

  exactScript('echo "done"');
  expect(await compile(context(null))).toMatchObject({
    ok: false,
    diagnostics: [{ message: './exact.mjs ios reported no built app with a bundle id' }],
  });
});

test.skipIf(process.platform === 'win32')(
  'names exact.mjs as the build tool, logs the build as exact_build and refuses an external build as Exact',
  async () => {
    exactScript('echo "error: Cargo has no shop-apple target"\nexit 2');
    const records: unknown[] = [];
    const ctx = context(null);
    await withExact(async (project) => {
      const recipe = project.artifact({
        ...ctx,
        logWriter: () => ({ ...ctx.logWriter(), write: (record) => records.push(record) > 0 }),
      });
      expect(recipe.buildTool).toBe('exact.mjs');
      expect(() => recipe.validateExternal(join(root, 'Other.app'))).toThrow(
        'The Exact integration does not use external builds.',
      );
      await recipe.compile();
    });
    expect(records).toContainEqual(
      expect.objectContaining({ event: 'exact_build', msg: 'error: Cargo has no shop-apple target' }),
    );
  },
);

test.each([
  [{ app: { id: 'com.example.shop' } }, 'com.example.shop'],
  [{ app: { id: '' } }, null],
  [{ app: 'com.example.shop' }, null],
])('takes the bundle id from app.json app.id before any build: %j', async (manifest, id) => {
  writeFileSync(join(root, 'app.json'), JSON.stringify(manifest));

  expect(await withExact(async (project) => project.bundleId())).toBe(id);
});

test('reports an exact.mjs that cannot run', async () => {
  const result = await compile(context(null));

  expect(result).toMatchObject({
    ok: false,
    diagnostics: [{ message: expect.stringMatching(/^could not run \.\/exact\.mjs: /) }],
  });
});

test.skipIf(process.platform === 'win32')(
  'builds without a simulator, even one the shell names, unless app.json declares native modules',
  async () => {
    exactScript('echo "sim=$EXACT_SIM $*" > ran.txt\nexit 1');
    writeFileSync(join(root, 'app.json'), JSON.stringify({ app: { id: 'com.example.shop' }, modules: [] }));
    expect(await withExact(async (project) => project.targets)).toContain('hosted');

    const shell = testContext({ env: { ...process.env, EXACT_SIM: 'USER-SIM' } });
    expect(await compile({ ...context(null, null), operation: shell })).toMatchObject({ ok: false, exitCode: 1 });
    expect(readFileSync(join(root, 'ran.txt'), 'utf8')).toBe('sim= ios --no-install\n');

    writeFileSync(join(root, 'app.json'), JSON.stringify({ app: { id: 'com.example.shop' }, modules: ['shop-map'] }));
    await expect(compile(context(null, null))).rejects.toMatchObject({ failure: { code: 'STIM_BAD_ARG' } });
  },
);

describe('a build-only run, as stim ci build runs it', () => {
  const app = () => join(root, 'target', 'Shop.app');

  beforeEach(() => {
    vi.spyOn(volumeBudget, 'readVolumeSpaceAsync').mockResolvedValue([{ volume: '/', freeMb: 1024 ** 2, device: 7 }]);
    const runFileAsync = getExecutor().runFileAsync;
    vi.spyOn(getExecutor(), 'runFileAsync').mockImplementation(async (command, args, options) => {
      if (command === 'plutil') {
        const plist = readFileSync(String(args?.at(-1)), 'utf8');
        return JSON.stringify({ CFBundleIdentifier: plist.match(/<string>([^<]+)<\/string>/)?.[1] });
      }
      return runFileAsync(command, args, options);
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    exactScript(
      [
        `mkdir -p "${app()}"`,
        `printf '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.example.shop</string></dict></plist>' > "${app()}/Info.plist"`,
        'echo "sim=$EXACT_SIM $*" > ran.txt',
        `echo "host/apple: ${app()} (cargo 3.8 s); built and signed, installed on nothing (--no-install)"`,
      ].join('\n'),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test.skipIf(process.platform === 'win32')(
    'builds an app that declares no native modules with no simulator',
    async () => {
      writeFileSync(join(root, 'app.json'), JSON.stringify({ app: { id: 'com.example.shop' }, modules: [] }));

      const output = vi.fn<ReturnType<typeof testContext>['output']>();
      const built = await buildIosOperation(testContext({ projectRoot: root, cwd: root, output }), root, {
        remoteBuild: 'local',
      });

      expect(output).toHaveBeenCalledWith('stderr', expect.stringContaining('compiling Debug with exact.mjs'));
      expect(readFileSync(join(root, 'ran.txt'), 'utf8')).toBe('sim= ios --no-install\n');
      expect(built).toMatchObject({ bundleId: 'com.example.shop', configuration: 'Debug', builtOn: 'here' });
      expect(readFileSync(join(built.appPath, 'Info.plist'), 'utf8')).toContain('com.example.shop');
    },
  );

  test.skipIf(process.platform === 'win32')(
    'refuses an app that declares native modules before running Exact',
    async () => {
      writeFileSync(join(root, 'app.json'), JSON.stringify({ app: { id: 'com.example.shop' }, modules: ['shop-map'] }));

      await expect(
        buildIosOperation(testContext({ projectRoot: root, cwd: root }), root, { remoteBuild: 'local' }),
      ).rejects.toMatchObject({
        code: 'STIM_BAD_ARG',
        message:
          "This Exact app declares native modules in app.json, and Exact may run code on a simulator to read them, so on this Mac it builds only next to this workspace's own booted simulator.",
        remedy:
          'Build and run it with stim ios, or build it on a build machine with --remote-build, which gives the build a simulator of its own.',
      });
      expect(existsSync(join(root, 'ran.txt'))).toBe(false);
    },
  );
});

describe('an Exact build on a named build machine', () => {
  const XCODE = 'Xcode 27.0\nBuild version 27A266a';
  const bun = 'curl -fsSL https://bun.sh/install | BUN_INSTALL="$HOME/.bun-1.4.2" bash -s "bun-v1.4.2"';
  let app: string;
  let offers: { missing: { reason: string; commands: string[] }[] }[];

  function git(dir: string, ...args: string[]): void {
    execFileSync('git', ['-C', dir, ...args], {
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 't',
        GIT_AUTHOR_EMAIL: 't@t',
        GIT_COMMITTER_NAME: 't',
        GIT_COMMITTER_EMAIL: 't@t',
      },
    });
  }

  beforeEach(async () => {
    const repo = realpathSync(root);
    const exact2 = join(repo, 'pins', 'exact2');
    mkdirSync(exact2, { recursive: true });
    writeFileSync(join(exact2, 'rust-toolchain.toml'), '[toolchain]\nchannel = "1.97.0"\n');
    git(exact2, 'init', '-q');
    git(exact2, 'add', '.');
    git(exact2, 'commit', '-q', '-m', 'pin');
    app = join(repo, 'apps', 'shop-app');
    mkdirSync(app, { recursive: true });
    writeFileSync(
      join(app, 'exact.mjs'),
      [
        '#!/bin/sh',
        'const EXACT2 = resolve(import.meta.dir, process.env.EXACT2 ?? "../../pins/exact2");',
        'ensureBun("1.4.2");',
      ].join('\n'),
    );
    writeFileSync(join(app, 'app.json'), JSON.stringify({ app: { id: 'com.example.shop' } }));
    git(repo, 'init', '-q');
    writeConfigSetting({ scope: 'machine' }, 'remote.machines', ['mini']);
    writeFileSync(
      buildMachinesFile(),
      JSON.stringify({
        version: 2,
        machines: [
          {
            machine: 'mini',
            transport: 'tailscale',
            address: 'mini.tail.ts.net',
            deviceId: 'ab12',
            serverKey: 'KKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKA',
            state: 'approved',
            requestedAt: '2026-09-01T00:00:00.000Z',
          },
        ],
      }),
    );
    vi.spyOn(volumeBudget, 'readVolumeSpaceAsync').mockResolvedValue([{ volume: '/', freeMb: 1024 ** 2, device: 7 }]);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const executor = getExecutor();
    const runFile = executor.runFile;
    vi.spyOn(executor, 'runFile').mockImplementation((command, args, options) =>
      command === 'xcrun' && args?.includes('simctl')
        ? JSON.stringify({
            runtimes: [
              {
                identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-27-0',
                name: 'iOS 27.0',
                version: '27.0',
                platform: 'iOS',
                isAvailable: true,
                supportedDeviceTypes: [{ identifier: 'iPhone-17', name: 'iPhone 17' }],
              },
            ],
          })
        : runFile(command, args, options),
    );
    const runFileAsync = executor.runFileAsync;
    vi.spyOn(executor, 'runFileAsync').mockImplementation(async (command, args, options) => {
      if (command === 'xcodebuild') return XCODE;
      if (command === 'xcrun' && args?.includes('--show-sdk-version')) return '27.0';
      return runFileAsync(command, args, options);
    });
    const local = await iosToolchainAsync(app, null);
    vi.spyOn(tailnet, 'resolveEndpoint').mockResolvedValue({
      url: 'ws://127.0.0.1:1',
      host: 'mini',
      servername: 'mini',
    });
    offers = [];
    const connection = Object.assign(Object.create(BuildConnection.prototype), {
      host: [],
      close: () => {},
      request: async (method: string) => {
        if (method === 'job.start') return { result: { job: 'job-1' } };
        if (method !== 'build.offer') return { error: { code: 'busy', message: 'not expected in this case' } };
        return {
          result: {
            capacity: { running: 0, max: 1, diskFreeBytes: null, minDiskFreeBytes: 0, declined: null },
            warm: { checkout: false, dependencies: false, build: false },
            toolchain: {
              ...local,
              os: 'darwin',
              macosSdk: null,
              bundler: null,
              runtimes: [],
              jdk: null,
              androidSdk: null,
            },
            plugin: offers.shift() ?? { missing: [] },
          },
        };
      },
    });
    vi.spyOn(BuildConnection, 'open').mockResolvedValue(connection);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const build = () => {
    const env = { ...process.env };
    delete env.EXACT2;
    return buildIosOperation(testContext({ projectRoot: app, cwd: app, env }), app, { remoteBuild: 'mini' });
  };

  test.skipIf(process.platform === 'win32')(
    'a failed app install reports a dependency error without pairing advice',
    async () => {
      vi.spyOn(offloadClient, 'offloadBuild').mockResolvedValue({
        ok: false,
        machine: 'mini',
        reason: 'deps-failed: Exact app package install failed: lockfile would change',
      });
      await expect(build()).rejects.toMatchObject({
        code: 'STIM_DEPS_FAILED',
        message: 'mini: Exact app package install failed: lockfile would change',
        remedy: expect.not.stringContaining('doctor --fix'),
      });
    },
  );

  test.skipIf(process.platform === 'win32')(
    'refuses before building, with the commands that install each missing piece there',
    async () => {
      const sha = 'a'.repeat(40);
      const clone = `git clone https://github.com/someone/exact.git ~/.exact/exact2/${sha}`;
      const fetch = `git -C ~/.exact/exact2/${sha} fetch https://github.com/someone/exact.git ${sha}`;
      offers.push({
        missing: [
          { reason: 'no Bun 1.4.2 at ~/.bun-1.4.2', commands: [bun] },
          { reason: `no exact2 aaaaaaaaaa at ~/.exact/exact2/${sha}`, commands: [clone, fetch] },
        ],
      });

      await expect(build()).rejects.toMatchObject({
        code: 'STIM_OFFLOAD_REFUSED',
        message: [
          `mini: no Bun 1.4.2 at ~/.bun-1.4.2 there (install: ${bun})`,
          `no exact2 aaaaaaaaaa at ~/.exact/exact2/${sha} there (install: ${clone} && ${fetch})`,
        ].join('; '),
        remedy: [
          "On mini, install Exact's Bun 1.4.2 at ~/.bun-1.4.2:",
          bun,
          `On mini, install Exact's exact2 aaaaaaaaaa at ~/.exact/exact2/${sha}:`,
          clone,
          fetch,
        ].join('\n'),
      });
    },
  );

  test.skipIf(process.platform === 'win32')(
    'refuses with a pointer to that command when the machine loses it after the first check',
    async () => {
      offers.push({ missing: [] }, { missing: [{ reason: 'no Bun 1.4.2 at ~/.bun-1.4.2', commands: [bun] }] });

      await expect(build()).rejects.toMatchObject({
        code: 'STIM_OFFLOAD_REFUSED',
        message: expect.stringContaining(`no Bun 1.4.2 at ~/.bun-1.4.2 there (install: ${bun})`),
        remedy: 'Run the install command above on that machine, or rerun with --remote-build local.',
      });
    },
  );
});

test('refuses when the workspace simulator does not boot', async () => {
  exactScript('exit 0');

  await expect(compile(context(null, async () => ({ ok: false, reason: 'boot timed out' })))).rejects.toMatchObject({
    failure: { code: 'STIM_NO_DEVICE', message: 'boot timed out' },
  });
});

test.skipIf(process.platform === 'win32')(
  'waits for the boot before build admission, not before placement, and boots once',
  async () => {
    exactScript('[ "$EXACT_SIM" = SIM-2 ] && exit 7\nexit 1');
    let finish: (udid: string) => void = () => {};
    let calls = 0;
    await withExact(async (project) => {
      const recipe = project.artifact(
        context(null, () => {
          calls += 1;
          return new Promise((resolve) => (finish = (udid) => resolve({ ok: true, udid })));
        }),
      );

      await recipe.identity();
      let admitted = false;
      const admission = recipe.beforeLocalBuild?.().then(() => (admitted = true));
      await new Promise(setImmediate);
      expect(admitted).toBe(false);
      finish('SIM-2');
      await admission;

      expect(await recipe.compile()).toMatchObject({ ok: false, exitCode: 7 });
    });
    expect(calls).toBe(1);
  },
);

test("an Exact build is incremental when target/ already holds the simulator's Rust output for its configuration", async () => {
  const incremental = async (configuration: string | null) => {
    const identity = await withExact((project) => project.artifact(context(configuration)).identity());
    return 'incremental' in identity ? identity.incremental : undefined;
  };
  const triple = process.arch === 'arm64' ? 'aarch64-apple-ios-sim' : 'x86_64-apple-ios';
  mkdirSync(join(root, 'target', 'wasm32-unknown-unknown', 'host-dev'), { recursive: true });
  expect(await incremental(null)).toBe(false);

  mkdirSync(join(root, 'target', triple, 'host-dev'), { recursive: true });
  expect(await incremental('Debug')).toBe(true);
  expect(await incremental('Release')).toBe(false);
});

async function plan(options: IosCommandOptions) {
  const settingsContext = { projectPath: root, gitCommonDir: null, repoRoot: null };
  const env = { ...process.env };
  delete env.CARGO_TARGET_DIR;
  return withExact(async (project) => {
    if (!project.plan) throw new Error('The Exact plugin has no plan.');
    return project.plan(
      options,
      { context: settingsContext, settings: resolveSettings(settingsContext) },
      testContext({ env }),
    );
  });
}

test('plans an uncached build on this machine with the bundle id from app.json', async () => {
  writeFileSync(join(root, 'app.json'), JSON.stringify({ app: { id: 'com.example.shop' } }));
  expect(await plan({ remoteBuild: 'local', remote: 'auto' })).toEqual({
    platform: 'ios',
    fingerprint: null,
    cacheKey: null,
    cacheHit: false,
    provider: null,
    cacheSkipped: false,
    prebuild: null,
    outcome: 'cold',
    expectedMs: null,
    basis: 0,
    missReason: expect.objectContaining({
      kind: 'cache-skipped',
      summary: 'Exact builds incrementally in its own target/ directory',
    }),
    placement: 'this machine',
    bundleId: 'com.example.shop',
  });
});

test('a hosted plan leaves the runtime to the hosting Mac', async () => {
  writeFileSync(join(root, 'app.json'), JSON.stringify({ app: { id: 'com.example.shop' } }));
  expect(await plan({ remoteBuild: 'local', remote: 'auto', runtime: '99.0' })).toMatchObject({
    placement: 'this machine',
  });
});

test('refuses to plan the EAS device the run refuses', async () => {
  expect(await plan({ remote: 'eas' })).toEqual({
    refusal: expect.objectContaining({
      code: 'STIM_BAD_ARG',
      message: 'This project integration does not support the remote iOS target.',
    }),
  });
});

test('an app that declares native modules keeps an automatic placement here and refuses a hosted one', async () => {
  writeFileSync(join(root, 'app.json'), JSON.stringify({ app: { id: 'com.example.shop' }, modules: ['camera'] }));
  expect(await withExact(async (project) => project.targets)).not.toContain('hosted');
  expect(await plan({ remoteBuild: 'local', remote: 'auto' })).toMatchObject({
    placement: expect.stringMatching(/^this machine; an Exact app that declares native modules/),
  });
  for (const remote of ['mini-a', 'remote-only'])
    expect(await plan({ remoteBuild: 'local', remote })).toEqual({
      refusal: expect.objectContaining({
        code: 'STIM_BAD_ARG',
        message: expect.stringMatching(/^This app cannot run on a hosted iOS simulator: /),
      }),
    });
});

test('names why an Exact build that cannot offload stays here, and refuses a named build machine', async () => {
  writeFileSync(join(root, 'app.json'), JSON.stringify({ app: { id: 'com.example.shop' } }));
  expect(await plan({ remoteBuild: 'auto' })).toMatchObject({
    buildPlacement: { preference: 'auto', reason: 'builds on this machine: no remote machine is paired' },
  });
  expect(await plan({ remoteBuild: 'mini' })).toMatchObject({
    outcome: null,
    refusal: {
      code: 'STIM_OFFLOAD_REFUSED',
      message: expect.stringContaining('exact.mjs does not name its Bun version and exact2 checkout'),
    },
  });
});

test('refuses a scheme or an Xcode configuration Exact does not have', async () => {
  expect(await plan({ scheme: 'App' })).toMatchObject({ refusal: { code: 'STIM_BAD_ARG' } });
  expect(await plan({ configuration: 'Staging' })).toMatchObject({ refusal: { code: 'STIM_BAD_ARG' } });
});

test('estimates from earlier incremental runs once target/ holds the simulator build', async () => {
  const sample = (durationMs: number, incremental: boolean) => ({ at: 1, durationMs, phases: {}, incremental });
  writeFileSync(
    join(home, 'stats.json'),
    JSON.stringify({
      version: 1,
      history: { [realpathSync(root)]: { ios: { cold: [sample(300_000, false), sample(30_000, true)] } } },
    }),
  );
  expect(await plan({ remoteBuild: 'local' })).toMatchObject({ expectedMs: 300_000, basis: 1 });
  const triple = process.arch === 'arm64' ? 'aarch64-apple-ios-sim' : 'x86_64-apple-ios';
  mkdirSync(join(root, 'target', triple, 'host-dev'), { recursive: true });
  expect(await plan({ remoteBuild: 'local' })).toMatchObject({ expectedMs: 30_000, basis: 1 });
});
