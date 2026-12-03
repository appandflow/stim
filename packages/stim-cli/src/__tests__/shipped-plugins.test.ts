import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stimBuildId } from '@stim-cli/core/state';
import { copyShippedPlugins } from '../../build-plugins.ts';
import { getExecutor } from '../exec.ts';
import { shippedPluginDigestModule } from '../shipped-plugin-digest.ts';
import { shippedPluginSources } from '../shipped-plugins.ts';

let packages: string;

beforeEach(() => {
  packages = mkdtempSync(join(tmpdir(), 'stim-shipped-plugins-'));
});

afterEach(() => {
  rmSync(packages, { recursive: true, force: true });
});

function plugin(folder: string, name: string, files: string[] = []) {
  mkdirSync(join(packages, folder));
  writeFileSync(join(packages, folder, 'package.json'), JSON.stringify({ name, files }));
}

test('a shipped plugin takes its short name from its package name', () => {
  plugin('plugin-godot', '@stim-cli/plugin-godot');
  plugin('transport-local', '@stim-cli/transport-local');
  expect(shippedPluginSources(packages)).toEqual(new Map([['godot', join(packages, 'plugin-godot')]]));
});

test.each([
  ['another short name', '@stim-cli/plugin-godot-4'],
  ['another scope', 'stim-plugin-godot'],
])('a plugin folder whose package name gives %s fails the build', (_, name) => {
  plugin('plugin-godot', name);
  expect(() => shippedPluginSources(packages)).toThrow(/is named .*@stim-cli\/plugin-<name>/);
});

test("the build copies a shipped plugin's module files, and a change to any of them changes the build id", () => {
  plugin('plugin-ios', '@stim-cli/plugin-ios', ['plugin.mjs', 'lib/ios.mjs']);
  mkdirSync(join(packages, 'plugin-ios', 'lib'));
  writeFileSync(join(packages, 'plugin-ios', 'plugin.mjs'), "export { createProjectPlugin } from './lib/ios.mjs';\n");
  writeFileSync(join(packages, 'plugin-ios', 'lib', 'ios.mjs'), 'export const createProjectPlugin = () => ({});\n');
  const dist = join(packages, 'dist');
  mkdirSync(dist);
  writeFileSync(join(dist, 'cli.mjs'), 'export {};\n');
  const before = stimBuildId(dist);

  copyShippedPlugins(packages, dist);
  const copied = stimBuildId(dist);
  expect(readFileSync(join(dist, 'plugins', 'ios', 'lib', 'ios.mjs'), 'utf8')).toContain('createProjectPlugin');
  expect(copied).not.toBe(before);

  writeFileSync(
    join(packages, 'plugin-ios', 'lib', 'ios.mjs'),
    'export const createProjectPlugin = () => ({ ios: {} });\n',
  );
  copyShippedPlugins(packages, dist);
  expect(stimBuildId(dist)).not.toBe(copied);
});

test('shipped plugin contents cannot be interpreted as a second file in the build id', () => {
  const source = join(packages, 'ios');
  mkdirSync(source);
  writeFileSync(join(source, 'a'), 'prefixios/b\0suffix');
  const oneFile = shippedPluginDigestModule(packages);

  writeFileSync(join(source, 'a'), 'prefix');
  writeFileSync(join(source, 'b'), 'suffix');
  expect(shippedPluginDigestModule(packages)).not.toBe(oneFile);
});

test('each plugin package packs exactly its package.json and its declared files', async () => {
  const sources = shippedPluginSources(fileURLToPath(new URL('../../../', import.meta.url)));
  expect(sources.size).toBeGreaterThan(0);
  for (const dir of sources.values()) {
    const { files }: { files: string[] } = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    const packed: { files: { path: string }[] } = JSON.parse(
      await getExecutor().runFileAsync('pnpm', ['pack', '--dry-run', '--json'], { cwd: dir, timeoutMs: 30_000 }),
    );
    expect(packed.files.map((file) => file.path).toSorted()).toEqual(['package.json', ...files].toSorted());
  }
}, 60_000);

test('a listed file under a symbolic link fails the build', () => {
  plugin('plugin-ios', '@stim-cli/plugin-ios', ['link/ios.mjs']);
  const source = join(packages, 'plugin-ios');
  const lib = join(source, 'lib');
  mkdirSync(lib);
  writeFileSync(join(lib, 'ios.mjs'), 'export {};\n');
  symlinkSync(lib, join(source, 'link'), process.platform === 'win32' ? 'junction' : 'dir');

  expect(() => copyShippedPlugins(packages, join(packages, 'dist'))).toThrow(/link.*real directory/);
});
