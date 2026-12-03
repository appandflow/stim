import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stimBuildId } from '@stim-cli/core/state';
import { copyShippedPlugins } from '../../build-plugins.ts';
import { removeTree, seal, selfTest } from '../engine-store/tree.ts';
import { getExecutor } from '../exec.ts';
import { shippedPluginSources } from '../shipped-plugins.ts';
import { machineCopy } from './fixtures/machine-copy.ts';

const PACKAGE_COMMAND_TIMEOUT_MS = 60_000;
const ROUND_TRIP_TIMEOUT_MS = 2 * PACKAGE_COMMAND_TIMEOUT_MS + 5_000;

async function installFixture(packer: string, asset: string) {
  const temp = mkdtempSync(join(tmpdir(), 'stim-shipped-pack-'));
  const root = join(temp, 'engine');
  const scratch = join(root, '.tmp-package');
  onTestFinished(() => {
    for (const entry of readdirSync(root)) removeTree(join(root, entry));
    rmSync(temp, { recursive: true, force: true });
  });
  const packageDir = join(temp, 'stim-cli');
  const plugin = join(temp, 'plugin-ios');
  const dist = join(packageDir, 'dist');
  const install = join(temp, 'install');
  mkdirSync(root);
  mkdirSync(plugin);
  mkdirSync(install);
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(packageDir, 'package.json'), JSON.stringify({ name: 'stim', version: '1.0.0', files: ['dist'] }));
  writeFileSync(join(plugin, 'package.json'), JSON.stringify({ name: '@stim-cli/plugin-ios', files: [asset] }));
  writeFileSync(join(dist, 'cli.mjs'), 'export {};\n');
  writeFileSync(join(plugin, asset), 'throw new Error("Plugin module loaded during packaging");\n');
  if (process.platform !== 'win32') chmodSync(join(plugin, asset), 0o755);
  writeFileSync(join(plugin, '.gitignore'), '*.log\n');
  writeFileSync(join(plugin, 'debug.log'), 'local diagnostic\n');
  copyShippedPlugins(temp, dist);

  const exec = getExecutor();
  await exec.runFileAsync(packer, ['pack', '--pack-destination', temp], {
    cwd: packageDir,
    timeoutMs: PACKAGE_COMMAND_TIMEOUT_MS,
  });
  await exec.runFileAsync(
    'npm',
    ['install', '--no-save', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', join(temp, 'stim-1.0.0.tgz')],
    { cwd: install, timeoutMs: PACKAGE_COMMAND_TIMEOUT_MS },
  );
  renameSync(join(install, 'node_modules', 'stim'), scratch);
  return { root, scratch, build: stimBuildId(dist), plugin: join(scratch, 'dist', 'plugins', 'ios') };
}

test.each(['npm', 'pnpm'])(
  '%s pack and install preserves only the declared non-executable assets',
  async (packer) => {
    const { root, scratch, build, plugin } = await installFixture(packer, 'runtime.mjs');
    expect(readdirSync(plugin).toSorted()).toEqual(['package.json', 'runtime.mjs']);
    expect(statSync(join(plugin, 'runtime.mjs')).mode & 0o111).toBe(0);
    expect(seal(root, scratch)).toBe(build);
  },
  60_000,
);

test(
  'an npm checkout pack that drops a listed file cannot seal under the original build id',
  async () => {
    const { root, scratch, build, plugin } = await installFixture('npm', 'runtime.orig');
    expect(readdirSync(plugin)).toEqual(['package.json']);
    expect(stimBuildId(join(scratch, 'dist'))).toBe(build);
    expect(() => seal(root, scratch)).toThrow(/digest does not match/);
    expect(readdirSync(root)).toEqual(['.tmp-package']);
  },
  ROUND_TRIP_TIMEOUT_MS,
);

test.skipIf(process.platform === 'win32')(
  'sealing rejects a plugin file that gained execute bits',
  async () => {
    const { root, scratch, plugin } = await installFixture('npm', 'runtime.mjs');
    chmodSync(join(plugin, 'runtime.mjs'), 0o755);
    expect(() => seal(root, scratch)).toThrow(/must be non-executable/);
  },
  60_000,
);

test('the incoming self-test rejects a staged package that an older worker can seal by build ID', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'stim-shipped-self-test-'));
  vi.stubEnv('STIM_HOME', join(temp, 'home'));
  onTestFinished(() => {
    vi.unstubAllEnvs();
    rmSync(temp, { recursive: true, force: true });
  });
  const installed = machineCopy(fileURLToPath(new URL('../..', import.meta.url)), join(temp, 'prefix'));
  const build = stimBuildId(join(installed, 'dist'));
  if (!build) throw new Error('The incoming Stim package must be built before testing');
  const root = join(temp, 'staging');
  mkdirSync(root);
  renameSync(installed, join(root, build));
  const dist = join(root, build, 'dist');

  await selfTest(root, build);
  rmSync(join(dist, 'plugins', 'godot', 'package.json'));
  expect(stimBuildId(dist)).toBe(build);
  await expect(selfTest(root, build)).rejects.toThrow(/Shipped plugin digest does not match/);
}, 60_000);

test(
  'each plugin package packs exactly its package.json and its declared files',
  async () => {
    const sources = shippedPluginSources(fileURLToPath(new URL('../../../', import.meta.url)));
    expect(sources.size).toBeGreaterThan(0);
    for (const dir of sources.values()) {
      const { files }: { files: string[] } = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
      const packed: { files: { path: string }[] } = JSON.parse(
        await getExecutor().runFileAsync('pnpm', ['pack', '--dry-run', '--json'], {
          cwd: dir,
          timeoutMs: PACKAGE_COMMAND_TIMEOUT_MS,
        }),
      );
      expect(packed.files.map((file) => file.path).toSorted()).toEqual(['package.json', ...files].toSorted());
    }
  },
  ROUND_TRIP_TIMEOUT_MS,
);
