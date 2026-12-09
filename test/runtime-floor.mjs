import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const repositoryRoot = join(import.meta.dirname, '..');
const require = createRequire(join(repositoryRoot, 'packages', 'stim-cli', 'package.json'));
const packageDirs = [
  'stim-cli',
  'core',
  'cache',
  'cache-s3',
  'agent-driver',
  'agent-driver-agent-device',
  'agent-driver-argent',
  'ci',
  'transport',
  'transport-tailscale',
  'transport-local',
  'server',
];

for (const directory of packageDirs) {
  const root = join(repositoryRoot, 'packages', directory);
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.type, 'module', `${pkg.name} must declare ESM`);
  assert.equal(pkg.engines.node, '>=22.12.0', `${pkg.name} must declare the runtime range`);

  const distFiles = readdirSync(join(root, 'dist'));
  assert.equal(
    distFiles.some((file) => file.endsWith('.js') || file.endsWith('.cjs') || file.endsWith('.cts')),
    false,
    `${pkg.name} dist must contain only ESM JavaScript and ESM declarations`,
  );
}

const entrypoints = [
  ['stim', 'createStim'],
  ['@stim-cli/core', 'configDir'],
  ['@stim-cli/core/process-identity', 'captureProcessIdentity'],
  ['@stim-cli/core/ownership-claim', 'tryAcquireClaim'],
  ['@stim-cli/core/state', 'loadConfig'],
  ['@stim-cli/core/oversight', 'oversee'],
  ['@stim-cli/core/noise', 'generateNoiseKeyPair'],
  ['@stim-cli/cache', 'loadCacheProvider'],
  ['@stim-cli/agent-driver', 'loadAgentDriver'],
  ['@stim-cli/agent-driver-agent-device', 'createAgentDriver'],
  ['@stim-cli/agent-driver-argent', 'createArgentActionReader'],
  ['@stim-cli/cache-s3', 'createS3FileCache', 'cache-s3'],
  ['@stim-cli/transport', 'loadTransport', 'server'],
  ['@stim-cli/transport-tailscale', 'createTransport', 'server'],
  ['@stim-cli/transport-local', 'createTransport', 'server'],
  ['stim/cache-manifest', 'register'],
];

for (const [specifier, exportName, context] of entrypoints) {
  const entryRequire = context ? createRequire(join(repositoryRoot, 'packages', context, 'package.json')) : require;
  assert.equal(
    typeof entryRequire(specifier)[exportName],
    'function',
    `require(${specifier}) must load ESM synchronously`,
  );
  const resolved = pathToFileURL(entryRequire.resolve(specifier)).href;
  assert.equal(typeof (await import(resolved))[exportName], 'function', `import(${specifier}) must load ESM`);
}

const stimDist = join(repositoryRoot, 'packages', 'stim-cli', 'dist');
const driverChunks = readdirSync(stimDist).filter((file) =>
  /^(?:agent-driver-agent-device|package)-.*\.mjs$/.test(file),
);
assert.ok(
  driverChunks.some((file) => file.startsWith('agent-driver-agent-device-')),
  'stim bundles the agent-device driver',
);
for (const file of driverChunks) await import(pathToFileURL(join(stimDist, file)).href);

const apiScratch = mkdtempSync(join(tmpdir(), 'stim-runtime-api-'));
try {
  mkdirSync(join(apiScratch, 'node_modules'));
  symlinkSync(join(repositoryRoot, 'packages', 'stim-cli'), join(apiScratch, 'node_modules', 'stim'), 'junction');
  const consumer = join(apiScratch, 'consumer.mts');
  writeFileSync(
    consumer,
    `import { createStim, type StimPlatform, type StimRunOptions, type StimRunResult, type StimStopResult } from 'stim';
const stim = createStim({ projectRoot: '.' });
const ios = await stim.run({ platform: 'ios', scheme: 'App' });
const udid: string | null = ios.facts.udid;
const iosPlatform: 'ios' = ios.platform;
const android = await stim.run({ platform: 'android', variant: 'debug' });
const serial: string | null = android.facts.serial;
const androidPlatform: 'android' = android.platform;
const macos = await stim.run({ platform: 'macos' });
const executable: string = macos.facts.executable;
const macosPlatform: 'macos' = macos.platform;
const web = await stim.run({ platform: 'web', headed: true });
const webPlatform: 'web' = web.platform;
const reused: boolean = web.facts.reused;
declare const platform: 'ios' | 'android';
const native = await stim.run({ platform });
const nativePlatform: 'ios' | 'android' = native.platform;
if (native.platform === 'ios') {
  const nativeUdid: string | null = native.facts.udid;
} else {
  const nativeSerial: string | null = native.facts.serial;
}
declare const options: StimRunOptions;
const dynamic: StimRunResult = await stim.run(options);
function runPlatform<P extends StimPlatform>(platform: P) {
  return stim.run({ platform });
}
const generic: StimRunResult = await runPlatform('ios');
const builtIos = await stim.build({ platform: 'ios', scheme: 'App', arch: 'arm64' });
const appPath: string = builtIos.facts.appPath;
const builtIosPlatform: 'ios' = builtIos.platform;
const builtAndroid = await stim.build({ platform: 'android', variant: 'debug', abi: 'x86_64' });
const apkPath: string = builtAndroid.facts.apkPath;
const builtMacos = await stim.build({ platform: 'macos' });
const macosBundle: string = builtMacos.facts.bundle;
const builtNative = await stim.build({ platform });
if (builtNative.platform === 'ios') {
  const path: string = builtNative.facts.appPath;
} else {
  const path: string = builtNative.facts.apkPath;
}
const result: StimStopResult = await stim.stop();
const ok: boolean = result.ok;
const status: string = result.outcomes.supervisor.status;
const summary: string = result.summary;
`,
  );
  const compilerArgs = [
    join(repositoryRoot, 'node_modules', 'typescript', 'bin', 'tsc'),
    '--ignoreConfig',
    '--noEmit',
    '--strict',
    '--skipLibCheck',
    'false',
    '--target',
    'ES2022',
    '--module',
    'NodeNext',
    '--moduleResolution',
    'NodeNext',
    '--types',
    'node',
    '--typeRoots',
    join(repositoryRoot, 'node_modules', '@types'),
    consumer,
  ];
  execFileSync(process.execPath, compilerArgs, { cwd: repositoryRoot, stdio: 'inherit' });
  for (const [source, rejectedProperty] of [
    ["await stim.run({ platform: 'ios', variant: 'debug' });", 'variant'],
    ["await stim.run({ platform: 'android', scheme: 'App' });", 'scheme'],
    ["await stim.run({ platform: 'web', slot: 'browser' });", 'slot'],
    ["await stim.build({ platform: 'ios', variant: 'debug' });", 'variant'],
    ["await stim.build({ platform: 'android', scheme: 'App' });", 'scheme'],
    ["(await stim.build({ platform: 'ios' })).facts.apkPath;", 'apkPath'],
    ["(await stim.run({ platform: 'ios' })).facts.serial;", 'serial'],
  ]) {
    writeFileSync(
      consumer,
      `import { createStim } from 'stim';
const stim = createStim({ projectRoot: '.' });
${source}
`,
    );
    assert.throws(
      () => execFileSync(process.execPath, compilerArgs, { cwd: repositoryRoot, encoding: 'utf8', stdio: 'pipe' }),
      (error) => error.status === 1 && error.stdout.includes(rejectedProperty),
      `the public API must reject ${source}`,
    );
  }
  const stim = require('stim').createStim({ projectRoot: apiScratch, home: join(apiScratch, 'home') });
  const diagnostics = await stim.diagnostics({ tail: 0 });
  assert.equal(diagnostics.records.length, 0, 'the API reads an empty workspace on the runtime floor');
  assert.ok(diagnostics.directory.startsWith(join(apiScratch, 'home')), 'the API uses its explicit home');
} finally {
  rmSync(apiScratch, { recursive: true, force: true });
}

const core = require('@stim-cli/core');
const importedCore = await import(pathToFileURL(require.resolve('@stim-cli/core')).href);
const identity = require('@stim-cli/core/process-identity');
const claims = await import(pathToFileURL(require.resolve('@stim-cli/core/ownership-claim')).href);
const state = require('@stim-cli/core/state');
const previousHome = process.env.STIM_HOME;
const home = mkdtempSync(join(tmpdir(), 'stim-runtime-lock-'));
process.env.STIM_HOME = home;
try {
  const captured = identity.captureProcessIdentity(process.pid);
  assert.equal(captured.ok, true, `process identity must work: ${captured.reason}`);
  assert.equal(identity.inspectProcessIdentity({ pid: process.pid, processToken: captured.token }), 'same');
  const lock = join(home, 'runtime.lock');
  assert.equal(
    core.withDirLock(lock, () => {
      assert.equal(claims.readClaimSet(`${lock}.claims`).live[0].owner.pid, process.pid);
      return importedCore.withDirLock(lock, () => 'nested', { waitMs: 0 });
    }),
    'nested',
  );
  assert.equal(existsSync(lock), false);
  assert.equal(
    state.withConfigLock(() => core.withDirLock(join(home, 'config.lock'), () => 'shared', { waitMs: 0 })),
    'shared',
  );
} finally {
  if (previousHome === undefined) delete process.env.STIM_HOME;
  else process.env.STIM_HOME = previousHome;
  rmSync(home, { recursive: true, force: true });
}

const version = execFileSync(process.execPath, ['packages/stim-cli/dist/cli.mjs', '--version'], {
  cwd: repositoryRoot,
  encoding: 'utf8',
}).trim();
const cliPackage = JSON.parse(readFileSync(join(repositoryRoot, 'packages', 'stim-cli', 'package.json'), 'utf8'));
assert.equal(version, cliPackage.version);

const serverVersion = execFileSync(process.execPath, ['packages/stim-cli/bin/stim.mjs', 'serve', '--version'], {
  cwd: repositoryRoot,
  encoding: 'utf8',
}).trim();
assert.equal(serverVersion, cliPackage.version);

const ciRequire = createRequire(join(repositoryRoot, 'packages', 'ci', 'package.json'));
assert.equal(typeof ciRequire('@stim-cli/ci').runCI, 'function');
assert.equal(typeof (await import(pathToFileURL(ciRequire.resolve('@stim-cli/ci')).href)).runCI, 'function');
const ciVersion = execFileSync(process.execPath, ['packages/stim-cli/bin/stim.mjs', 'ci', '--version'], {
  cwd: repositoryRoot,
  encoding: 'utf8',
}).trim();
assert.equal(ciVersion, cliPackage.version);

execFileSync(process.execPath, ['packages/stim-cli/dist/cli.mjs', '--help'], {
  cwd: repositoryRoot,
  stdio: 'pipe',
});

const pluginHome = mkdtempSync(join(tmpdir(), 'stim-plugin-runtime-'));
try {
  const plugin = (...args) =>
    JSON.parse(
      execFileSync(process.execPath, [join(repositoryRoot, 'packages/stim-cli/dist/cli.mjs'), 'plugin', ...args], {
        cwd: pluginHome,
        env: { ...process.env, STIM_HOME: pluginHome },
        encoding: 'utf8',
      }),
    );
  assert.ok(plugin('list', '--json').plugins.some((each) => each.name === 'builtin:agent-device'));
  for (const builtin of ['builtin:local', 'builtin:agent-device'])
    assert.equal(plugin('test', builtin, '--json').passed, true, `the bundled kit worker loads ${builtin}`);
  const godotPackage = '@stim-cli/plugin-godot';
  const godotSource = join(repositoryRoot, 'packages/plugin-godot');
  const godotVersion = JSON.parse(readFileSync(join(godotSource, 'package.json'), 'utf8')).version;
  writeFileSync(join(pluginHome, 'config.json'), JSON.stringify({ plugins: ['godot'] }));
  assert.match(
    plugin('list', '--json').plugins.find((each) => each.name === 'godot').reason,
    /@stim-cli\/plugin-godot is not installed; install it with stim plugin add @stim-cli\/plugin-godot/,
    'the built package ships no godot plugin',
  );
  const godotInstall = join(pluginHome, 'plugins', `${godotPackage.replace('/', '+')}@${godotVersion}`);
  const integrity = `sha512-${godotPackage}@${godotVersion}`;
  mkdirSync(join(godotInstall, 'node_modules', '@stim-cli'), { recursive: true });
  cpSync(godotSource, join(godotInstall, 'node_modules', godotPackage), { recursive: true });
  writeFileSync(
    join(godotInstall, 'package-lock.json'),
    JSON.stringify({ packages: { [`node_modules/${godotPackage}`]: { version: godotVersion, integrity } } }),
  );
  writeFileSync(
    join(godotInstall, 'install.json'),
    JSON.stringify({ package: godotPackage, version: godotVersion, integrity, installedAt: new Date(0).toISOString() }),
  );
  for (const name of ['godot', godotPackage]) {
    writeFileSync(join(pluginHome, 'config.json'), JSON.stringify({ plugins: [name] }));
    assert.deepEqual(
      plugin('list', '--json').plugins.find((each) => each.name === name),
      {
        name,
        source: 'machine',
        kinds: { project: 2 },
        selectedBy: ['plugins'],
        accepted: true,
        package: godotPackage,
        install: 'npm',
        installDir: godotInstall,
        version: godotVersion,
      },
      `the built package resolves ${name} to its stim plugin add install`,
    );
  }
  const sentinel = join(pluginHome, 'imported');
  const sentinelPlugin = join(pluginHome, 'sentinel-plugin');
  mkdirSync(sentinelPlugin);
  writeFileSync(
    join(sentinelPlugin, 'package.json'),
    JSON.stringify({
      name: 'stim-plugin-sentinel',
      type: 'module',
      stimPlugin: {
        kinds: { project: 2 },
        project: {
          id: 'sentinel',
          name: 'Sentinel',
          markers: ['sentinel.marker'],
          module: 'plugin.mjs',
          targets: { ios: {} },
        },
      },
    }),
  );
  writeFileSync(
    join(sentinelPlugin, 'plugin.mjs'),
    `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(sentinel)}, '');\nthrow new Error('the sentinel module ran');\n`,
  );
  writeFileSync(join(pluginHome, 'config.json'), JSON.stringify({ plugins: [sentinelPlugin] }));
  const stimIn = (cwd, ...args) =>
    spawnSync(process.execPath, [join(repositoryRoot, 'packages/stim-cli/dist/cli.mjs'), ...args], {
      cwd,
      env: { ...process.env, STIM_HOME: pluginHome, STIM_DAEMON: 'off', HOME: pluginHome, USERPROFILE: pluginHome },
      encoding: 'utf8',
    });
  const app = join(pluginHome, 'app');
  mkdirSync(app);
  writeFileSync(join(app, 'package.json'), JSON.stringify({ dependencies: { 'react-native': '0.81.0' } }));
  writeFileSync(join(app, 'sentinel.marker'), '');
  for (const args of [['status', '--json'], ['ios', '--plan', '--json'], ['android', '--plan', '--json'], ['stop']]) {
    stimIn(app, ...args);
    assert.equal(existsSync(sentinel), false, `stim ${args.join(' ')} in a React Native app imports no plugin module`);
  }
  const own = join(pluginHome, 'sentinel-project');
  mkdirSync(own);
  writeFileSync(join(own, 'sentinel.marker'), '');
  const refused = stimIn(own, 'ios', '--plan', '--json');
  assert.notEqual(refused.status, 0);
  assert.match(refused.stdout, /"code":"STIM_NO_PROJECT".*the sentinel module ran/);
  assert.equal(existsSync(sentinel), true, "the plugin's own root imports its module");
  const lingering = join(pluginHome, 'lingering-plugin');
  mkdirSync(lingering);
  writeFileSync(
    join(lingering, 'package.json'),
    JSON.stringify({
      name: 'stim-plugin-lingering',
      type: 'module',
      stimPlugin: {
        kinds: { project: 2 },
        project: {
          id: 'lingering',
          name: 'Lingering',
          markers: ['lingering.marker'],
          module: 'plugin.mjs',
          targets: { ios: {} },
        },
      },
    }),
  );
  writeFileSync(
    join(lingering, 'plugin.mjs'),
    `setInterval(() => {}, 1000);
const ios = {
  cacheIneligible: 'fixture',
  configurationProblem: () => null,
  bundleId: () => 'dev.stim.lingering',
  simulator: () => null,
  incremental: () => undefined,
  build: ({ env }) => ({ argv: ['/usr/bin/true'], env }),
  result: () => ({ app: null, diagnostics: [] }),
  doctor: () => [],
};
export const createProjectPlugin = () => ({ ios });
`,
  );
  writeFileSync(join(pluginHome, 'config.json'), JSON.stringify({ plugins: [lingering] }));
  const lingeringRoot = join(pluginHome, 'lingering-project');
  mkdirSync(lingeringRoot);
  writeFileSync(join(lingeringRoot, 'lingering.marker'), '');
  const ended = spawnSync(
    process.execPath,
    [join(repositoryRoot, 'packages/stim-cli/dist/cli.mjs'), 'ios', '--plan', '--json'],
    {
      cwd: lingeringRoot,
      env: { ...process.env, STIM_HOME: pluginHome, STIM_DAEMON: 'off', HOME: pluginHome, USERPROFILE: pluginHome },
      encoding: 'utf8',
      timeout: 60_000,
    },
  );
  assert.equal(ended.signal, null, 'a command whose plugin module keeps a timer ends once its result is written');
  assert.match(ended.stdout, /dev\.stim\.lingering|"code"/);
} finally {
  rmSync(pluginHome, { recursive: true, force: true });
}

const statsHome = mkdtempSync(join(tmpdir(), 'stim-stats-runtime-'));
try {
  writeFileSync(join(statsHome, 'stats.json'), JSON.stringify({ version: 1, machine: { ios: { runs: 3, hits: 2 } } }));
  const options = { cwd: statsHome, env: { ...process.env, STIM_HOME: statsHome }, encoding: 'utf8' };
  const cli = execFileSync(
    process.execPath,
    [join(repositoryRoot, 'packages/stim-cli/dist/cli.mjs'), 'stats', '--json'],
    options,
  );
  const { createStim } = await import(pathToFileURL(join(repositoryRoot, 'packages/stim-cli/dist/api.mjs')).href);
  const report = await createStim({ projectRoot: statsHome, home: statsHome }).stats();
  assert.deepEqual(report, JSON.parse(cli));
  assert.equal(report.machine.ios.runs, 3);
} finally {
  rmSync(statsHome, { recursive: true, force: true });
}
