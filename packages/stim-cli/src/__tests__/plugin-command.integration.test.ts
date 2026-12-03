import { spawnSync } from 'node:child_process';
import {
  chmodSync,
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
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { killStimdUnder } from '../../../../vitest.kill-run-processes.ts';
import { runCli } from '../cli/define-op.ts';
import plugin from '../commands/plugin.ts';
import { pluginRefFindings } from '../plugin-refs.ts';
import { readSettingsContext } from '../workspace/settings-payload.ts';
import { installKnownPlugin } from './_plugin-fixture.ts';

const fixtures = fileURLToPath(new URL('../../../../test/fixtures/plugins', import.meta.url));

let base: string;
let cwd: string;

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'stim-plugin-command-')));
  mkdirSync(join(base, 'home'));
  process.env.STIM_HOME = join(base, 'home');
  cwd = process.cwd();
  process.exitCode = undefined;
});

afterEach(() => {
  process.chdir(cwd);
  rmSync(base, { recursive: true, force: true });
  delete process.env.STIM_HOME;
  process.exitCode = undefined;
  vi.restoreAllMocks();
});

async function stim(args: string[], dir: string): Promise<{ payload: unknown; exitCode: number }> {
  process.chdir(dir);
  const out: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((line: string) => void out.push(line));
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  await runCli(plugin, args, { version: '9.9.9' });
  const exitCode = typeof process.exitCode === 'number' ? process.exitCode : 0;
  process.exitCode = undefined;
  vi.restoreAllMocks();
  expect(out).toHaveLength(1);
  return { payload: JSON.parse(out.join('')), exitCode };
}

test('plugin test passes a fixture, fails its stim-importing twin, and refuses a kind it does not run', async () => {
  const passing = await stim(['test', 'transport-fixture', '--json'], fixtures);
  expect(passing).toMatchObject({ exitCode: 0, payload: { kinds: { transport: 1 }, passed: true } });

  const twin = await stim(['test', '.', '--json'], join(fixtures, 'driver-fixture-imports-stim'));
  expect(twin).toMatchObject({
    exitCode: 1,
    payload: { passed: false, checks: [{ kind: 'agent-driver', name: 'the module loads', passed: false }] },
  });

  writeFileSync(
    join(base, 'package.json'),
    JSON.stringify({ name: 'provider', main: 'index.mjs', stimPlugin: { kinds: { 'cache-provider': 1 } } }),
  );
  writeFileSync(join(base, 'index.mjs'), 'throw new Error("plugin test imported a cache provider");\n');
  expect(await stim(['test', '.', '--json'], base)).toEqual({
    exitCode: 1,
    payload: { code: 'STIM_BAD_ARG', message: expect.stringContaining('(cache-provider)'), remedy: expect.any(String) },
  });
});

test('plugin list names the bundled plugins and a cache provider it cannot load', async () => {
  const app = join(base, 'app');
  mkdirSync(app);
  writeFileSync(join(app, 'package.json'), JSON.stringify({ name: 'app', dependencies: { expo: '*' } }));
  writeFileSync(join(app, '.stim.json'), JSON.stringify({ cache: { provider: 'missing-provider' } }));
  const { payload, exitCode } = await stim(['list', '--json'], app);
  expect(exitCode).toBe(0);
  expect(payload).toEqual({
    api: { 'cache-provider': 1, transport: 1, 'agent-driver': 1, project: 2 },
    plugins: [
      expect.objectContaining({ name: 'builtin:local', kinds: { transport: 1 }, accepted: true }),
      expect.objectContaining({ name: 'builtin:tailscale', kinds: { transport: 1 }, accepted: true }),
      expect.objectContaining({ name: 'builtin:agent-device', kinds: { 'agent-driver': 1 }, accepted: true }),
      {
        name: 'missing-provider',
        source: 'project',
        kinds: {},
        selectedBy: ['cache.provider'],
        accepted: false,
        reason: expect.stringContaining('does not resolve'),
        baseDir: app,
      },
    ],
  });
});

test('a project plugin with no entry module is listed, tested and reported from its package.json alone', async () => {
  const manifest = (project: unknown) =>
    JSON.stringify({ name: 'stim-plugin-godot', stimPlugin: { kinds: { project: 1 }, project } });
  const good = join(base, 'godot');
  const taken = join(base, 'taken');
  mkdirSync(good);
  mkdirSync(taken);
  writeFileSync(join(good, 'package.json'), manifest({ id: 'godot', name: 'Godot', markers: ['project.godot'] }));
  writeFileSync(join(taken, 'package.json'), manifest({ id: 'react-native', name: 'Mine', markers: ['mine.cfg'] }));
  writeFileSync(join(base, 'home', 'config.json'), JSON.stringify({ plugins: [good, taken] }));

  const { payload } = await stim(['list', '--json'], base);
  expect(payload).toEqual({
    api: expect.any(Object),
    plugins: [
      expect.objectContaining({ source: 'builtin' }),
      expect.objectContaining({ source: 'builtin' }),
      expect.objectContaining({ source: 'builtin' }),
      {
        name: good,
        source: 'machine',
        kinds: { project: 1 },
        selectedBy: ['plugins'],
        accepted: true,
        package: 'stim-plugin-godot',
        install: 'directory',
      },
      {
        name: taken,
        source: 'machine',
        kinds: { project: 1 },
        selectedBy: ['plugins'],
        accepted: false,
        reason: expect.stringContaining('"react-native" is the id of a project integration Stim bundles'),
        package: 'stim-plugin-godot',
        install: 'directory',
      },
    ],
  });

  const settings = await readSettingsContext(base, process.env);
  expect(await pluginRefFindings({ ...settings, projectPath: base })).toEqual([
    expect.objectContaining({
      code: 'plugin-ref',
      title: `plugins names ${taken}, which this Stim cannot load`,
      fix: expect.stringContaining('stim settings set plugins'),
    }),
  ]);

  expect(await stim(['test', '.', '--json'], good)).toMatchObject({
    exitCode: 0,
    payload: { kinds: { project: 1 }, skipped: [], passed: true },
  });
  expect(await stim(['test', taken, '--json'], base)).toMatchObject({
    exitCode: 1,
    payload: {
      passed: false,
      checks: expect.arrayContaining([
        { kind: 'project', name: 'stimPlugin.project.id is not taken', passed: false, error: expect.any(String) },
      ]),
    },
  });
});

test.each(['ios', 'android'] as const)(
  '%s plan from a conventional Android folder uses the React Native owner despite a combined plugin',
  (platform) => {
    const cli = fileURLToPath(new URL('../../bin/cli.ts', import.meta.url));
    const owner = join(base, 'app');
    const android = join(owner, 'android');
    const pluginDir = join(base, 'fixture');
    for (const dir of [android, pluginDir]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(owner, 'package.json'), JSON.stringify({ dependencies: { 'react-native': '*' } }));
    for (const file of ['settings.gradle', 'gradlew', 'fixture.marker']) writeFileSync(join(android, file), '');
    writeFileSync(join(base, 'home', 'config.json'), JSON.stringify({ plugins: [pluginDir] }));
    writeFileSync(
      join(pluginDir, 'package.json'),
      JSON.stringify({
        name: 'fixture',
        stimPlugin: {
          kinds: { project: 2 },
          project: {
            id: 'fixture',
            name: 'Fixture',
            markers: ['fixture.marker'],
            module: 'plugin.mjs',
            targets: { ios: {}, android: { build: { debug: ['fixture', '{output}'], output: 'apk' } } },
          },
        },
      }),
    );
    writeFileSync(join(pluginDir, 'plugin.mjs'), 'throw new Error("unexpected plugin import");');

    const result = spawnSync(process.execPath, [cli, platform, '--plan', '--eas-profile', 'fixture', '--json'], {
      cwd: android,
      env: { ...process.env, PWD: android, STIM_DAEMON: 'off', STIM_NO_UPDATE_CHECK: '1' },
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      code: 'STIM_BAD_ARG',
      message: expect.stringContaining('--eas-profile requires an Expo project'),
    });
  },
  20_000,
);

test.skipIf(process.platform === 'win32')(
  "plugin test checks a project plugin's module path without importing the module",
  async () => {
    const sentinel = join(base, 'imported');
    const dir = join(base, 'ios-plugin');
    mkdirSync(dir);
    const project = {
      id: 'ios-thing',
      name: 'Thing',
      markers: ['thing.cfg'],
      module: 'plugin.mjs',
      targets: { ios: {} },
    };
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'thing', stimPlugin: { kinds: { project: 2 }, project } }),
    );
    writeFileSync(
      join(dir, 'plugin.mjs'),
      `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(sentinel)}, '');\n`,
    );
    expect(await stim(['test', dir, '--json'], base)).toMatchObject({ exitCode: 0, payload: { passed: true } });

    rmSync(join(dir, 'plugin.mjs'));
    writeFileSync(join(base, 'outside.mjs'), '');
    symlinkSync(join(base, 'outside.mjs'), join(dir, 'plugin.mjs'));
    expect(await stim(['test', dir, '--json'], base)).toMatchObject({
      exitCode: 1,
      payload: {
        checks: expect.arrayContaining([
          {
            kind: 'project',
            name: 'stimPlugin.project.module is a file inside the plugin directory',
            passed: false,
            error: expect.stringContaining('outside the plugin directory'),
          },
        ]),
      },
    });
    expect(existsSync(sentinel)).toBe(false);
  },
);

test.each([
  [
    'a package that is not installed',
    '@stim-cli/plugin-godt',
    false,
    'is not installed; install it with stim plugin add @stim-cli/plugin-godt',
    'stim plugin remove @stim-cli/plugin-godt',
  ],
  [
    'an installed name whose id an earlier directory holds',
    'godot',
    true,
    'is the id of the plugin at',
    'stim plugin remove godot',
  ],
])(
  'doctor advises a rejected name entry, %s, without a package.json to correct',
  async (_, name, clone, reason, fix) => {
    const dir = join(base, 'clone');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({
        name: 'stim-plugin-godot',
        stimPlugin: { kinds: { project: 1 }, project: { id: 'godot', name: 'Godot', markers: ['project.godot'] } },
      }),
    );
    if (clone) installKnownPlugin('godot', join(base, 'home'));
    writeFileSync(join(base, 'home', 'config.json'), JSON.stringify({ plugins: clone ? [dir, name] : [name] }));
    const settings = await readSettingsContext(base, process.env);
    const [finding, ...rest] = await pluginRefFindings({ ...settings, projectPath: base });
    expect(rest).toEqual([]);
    expect(finding).toMatchObject({ code: 'plugin-ref', title: `plugins names ${name}, which this Stim cannot load` });
    expect(finding?.detail).toContain(reason);
    expect(finding?.fix).toContain(fix);
    expect(finding?.fix).not.toMatch(/package\.json|name a plugin this Stim ships/i);
  },
);

test('a directory with no entry module is read directly only when it declares the project kind', async () => {
  const transport = join(base, 'transport');
  mkdirSync(transport);
  writeFileSync(
    join(transport, 'package.json'),
    JSON.stringify({ name: 'transport', stimPlugin: { kinds: { transport: 1 } } }),
  );
  expect(await stim(['test', transport, '--json'], base)).toEqual({
    exitCode: 1,
    payload: { code: 'STIM_BAD_ARG', message: expect.stringContaining('does not resolve'), remedy: expect.any(String) },
  });
});

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'plugin list reports a plugins entry it cannot read instead of failing',
  async () => {
    const locked = join(base, 'locked');
    mkdirSync(locked);
    writeFileSync(join(base, 'home', 'config.json'), JSON.stringify({ plugins: [locked] }));
    chmodSync(locked, 0o000);
    try {
      const { payload, exitCode } = await stim(['list', '--json'], base);
      expect(exitCode).toBe(0);
      expect(payload).toMatchObject({
        plugins: expect.arrayContaining([
          expect.objectContaining({
            name: locked,
            source: 'machine',
            kinds: {},
            selectedBy: ['plugins'],
            accepted: false,
            reason: expect.stringContaining('has no readable package.json: EACCES'),
          }),
        ]),
      });
    } finally {
      chmodSync(locked, 0o755);
    }
  },
);

test('a plugin under test sees only its scratch environment, and its output never reaches stdout', () => {
  const cli = fileURLToPath(new URL('../../bin/cli.ts', import.meta.url));
  const scratchRoot = join(base, 'tmp');
  mkdirSync(scratchRoot);
  const run = spawnSync(process.execPath, [cli, 'plugin', 'test', 'noisy-fixture', '--json'], {
    cwd: fixtures,
    env: { ...process.env, TMPDIR: scratchRoot, STIM_HOME: join(base, 'home'), STIM_SECRET_TOKEN: 'not for plugins' },
    encoding: 'utf8',
  });
  expect(run.status).toBe(0);
  expect(JSON.parse(run.stdout)).toMatchObject({ reference: 'noisy-fixture', passed: true });
  expect(run.stderr).toContain('noisy-fixture loaded');
  const seen = JSON.parse(/noisy-fixture env (\{.*\})/.exec(run.stderr)?.[1] ?? '{}');
  expect(Object.keys(seen).toSorted()).toEqual(['HOME', 'PATH', 'STIM_AGENT_DEVICE_BIN', 'STIM_HOME']);
  for (const value of Object.values(seen)) expect(value).toContain(join(scratchRoot, 'stim-plugin-test-'));
});

test.skipIf(process.platform === 'win32')(
  'verified PWD preserves iOS ownership and Godot Android',
  () => {
    const cli = fileURLToPath(new URL('../../bin/cli.ts', import.meta.url));
    const owner = join(base, 'app');
    const target = join(base, 'external');
    const link = join(owner, 'ios');
    const jump = join(owner, 'jump');
    const pluginDir = join(base, 'fixture');
    const sentinel = join(base, 'imported');
    for (const dir of [owner, target, pluginDir]) mkdirSync(dir);
    writeFileSync(join(owner, 'package.json'), JSON.stringify({ dependencies: { 'react-native': '*' } }));
    writeFileSync(join(target, 'project.godot'), '');
    symlinkSync(target, link, 'dir');
    mkdirSync(join(target, 'child'));
    symlinkSync(join(target, 'child'), jump, 'dir');
    installKnownPlugin('godot', join(base, 'home'));
    writeFileSync(join(base, 'home', 'config.json'), JSON.stringify({ plugins: [pluginDir, 'godot'] }));
    writeFileSync(
      join(pluginDir, 'package.json'),
      JSON.stringify({
        name: 'fixture',
        stimPlugin: {
          kinds: { project: 2 },
          project: {
            id: 'fixture',
            name: 'Fixture',
            markers: ['project.godot'],
            module: 'plugin.mjs',
            targets: { ios: {} },
          },
        },
      }),
    );
    writeFileSync(
      join(pluginDir, 'plugin.mjs'),
      `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(sentinel)}, ''); throw new Error('fixture imported');`,
    );

    const run = (args: string[], pwd = link, workingDir = target) =>
      spawnSync(process.execPath, [cli, ...args, ...(args[0] === 'ci' ? [] : ['--json'])], {
        cwd: workingDir,
        env: { ...process.env, PWD: pwd, STIM_DAEMON: 'off', STIM_NO_UPDATE_CHECK: '1' },
        encoding: 'utf8',
        timeout: 15_000,
      });
    try {
      for (const args of [['ios', '--plan'], ['ios']]) {
        const result = run(args);
        expect(result.status).toBe(1);
        expect(JSON.parse(result.stdout)).toMatchObject({
          code: 'STIM_NO_PROJECT',
          message: expect.stringContaining('native folder owned by a React Native or Expo project'),
        });
        expect(existsSync(sentinel)).toBe(false);
      }

      const ciHome = join(base, 'ci');
      mkdirSync(ciHome);
      writeFileSync(join(ciHome, 'config.json'), JSON.stringify({ plugins: [pluginDir] }));
      for (const stage of ['run', 'build']) {
        const result = run(['ci', stage, '--platform', 'ios', '--home', ciHome]);
        expect(result.status).toBe(1);
        expect(JSON.parse(result.stdout)).toMatchObject({
          projectRoot: target,
          failure: {
            code: 'STIM_NO_PROJECT',
            message: expect.stringContaining('native folder owned by a React Native or Expo project'),
          },
        });
        expect(existsSync(sentinel)).toBe(false);
      }

      const explicitRoot = join(base, 'explicit');
      mkdirSync(explicitRoot);
      const explicit = run(['ci', 'build', '--platform', 'ios', '--project', explicitRoot]);
      expect(explicit.status).toBe(1);
      expect(JSON.parse(explicit.stdout)).toMatchObject({
        projectRoot: explicitRoot,
        failure: { code: 'STIM_NO_PROJECT' },
      });
      expect(existsSync(sentinel)).toBe(false);

      const doctor = run(['doctor', '--platform', 'ios']);
      expect(doctor.stdout).toContain('native folder owned by a React Native or Expo project');
      expect(existsSync(sentinel)).toBe(false);
      expect(JSON.parse(run(['doctor']).stdout)).toMatchObject({ project: target });
      expect(existsSync(sentinel)).toBe(false);

      for (const pwd of [link, `${jump}/..`]) {
        const android = run(['android', '--plan'], pwd);
        expect(android.status).toBe(0);
        expect(JSON.parse(android.stdout)).toMatchObject({
          platform: 'android',
          missReason: { summary: expect.stringContaining('@stim-cli/plugin-godot') },
        });
      }

      const caseAlias = join(base, 'EXTERNAL');
      const androidDoctor = run(['doctor', '--platform', 'android'], existsSync(caseAlias) ? caseAlias : target);
      expect(JSON.parse(androidDoctor.stdout)).toMatchObject({ project: target });

      const ownerAlias = join(base, 'APP');
      const iosDoctor = run(['doctor', '--platform', 'ios'], existsSync(ownerAlias) ? ownerAlias : owner, owner);
      expect(JSON.parse(iosDoctor.stdout)).toMatchObject({ project: owner });

      for (const pwd of [owner, `${jump}/..`]) {
        expect(run(['ios', '--plan'], pwd).stdout).toContain('fixture imported');
        expect(existsSync(sentinel)).toBe(true);
        rmSync(sentinel);
      }

      writeFileSync(join(base, 'home', 'config.json'), JSON.stringify({ plugins: [pluginDir] }));
      writeFileSync(
        join(pluginDir, 'package.json'),
        JSON.stringify({
          name: 'fixture',
          stimPlugin: {
            kinds: { project: 2 },
            project: {
              id: 'fixture',
              name: 'Fixture',
              markers: ['project.godot'],
              module: 'plugin.mjs',
              targets: { ios: {}, android: { build: { debug: ['fixture', '{output}'], output: 'apk' } } },
            },
          },
        }),
      );
      for (const pwd of [target, link]) {
        const android = run(['android', '--plan'], pwd);
        expect(android.status).toBe(0);
        expect(JSON.parse(android.stdout)).toMatchObject({
          platform: 'android',
          missReason: { summary: expect.stringContaining('fixture') },
        });
      }
      expect(JSON.parse(run(['ios', '--plan'], link).stdout)).toMatchObject({ code: 'STIM_NO_PROJECT' });
      expect(existsSync(sentinel)).toBe(false);
    } finally {
      killStimdUnder(base);
    }
  },
  20_000,
);

test.skipIf(process.platform === 'win32')(
  'doctor --fix runs the iOS module and its host children without the setup ticket',
  () => {
    const cli = fileURLToPath(new URL('../../bin/cli.ts', import.meta.url));
    const root = join(base, 'app');
    const pluginDir = join(base, 'fixture');
    const seen = join(base, 'module-env');
    const childSeen = join(base, 'child-env');
    for (const dir of [root, pluginDir]) mkdirSync(dir);
    writeFileSync(join(root, 'fixture.marker'), '');
    writeFileSync(join(base, 'home', 'config.json'), JSON.stringify({ plugins: [pluginDir] }));
    writeFileSync(
      join(pluginDir, 'package.json'),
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
    const record =
      'require("node:fs").writeFileSync(process.argv[1], JSON.stringify(process.env.STIM_ACCESS_TICKET ?? null))';
    writeFileSync(
      join(pluginDir, 'plugin.mjs'),
      `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(seen)}, JSON.stringify(process.env.STIM_ACCESS_TICKET ?? null));
export const createProjectPlugin = (host) => ({ ios: {
  cacheIneligible: 'fixture',
  configurationProblem: () => null,
  bundleId: () => 'dev.stim.fixture',
  simulator: () => null,
  incremental: () => undefined,
  build: () => ({ argv: [process.execPath], env: {} }),
  result: () => ({ app: null, diagnostics: [] }),
  doctor: async () => {
    await host.exec(process.execPath, ['-e', ${JSON.stringify(record)}, ${JSON.stringify(childSeen)}], { timeoutMs: 10000 });
    return [];
  },
} });
`,
    );
    try {
      const result = spawnSync(process.execPath, [cli, 'doctor', '--fix', '--platform', 'ios', '--json'], {
        cwd: root,
        env: {
          ...process.env,
          PWD: root,
          STIM_ACCESS_TICKET: 't'.repeat(42) + 'A',
          STIM_DAEMON: 'off',
          STIM_NO_UPDATE_CHECK: '1',
        },
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect(JSON.parse(result.stdout)).toMatchObject({ project: root });
      expect(JSON.parse(readFileSync(seen, 'utf8'))).toBeNull();
      expect(JSON.parse(readFileSync(childSeen, 'utf8'))).toBeNull();
    } finally {
      killStimdUnder(base);
    }
  },
  20_000,
);
