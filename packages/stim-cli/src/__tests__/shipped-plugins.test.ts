import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { stimBuildId } from '@stim-cli/core/state';
import { copyShippedPlugins } from '../../build-plugins.ts';
import { shippedPluginSources } from '../shipped-plugins.ts';

let packages: string;

beforeEach(() => {
  packages = mkdtempSync(join(tmpdir(), 'stim-shipped-plugins-'));
});

afterEach(() => {
  rmSync(packages, { recursive: true, force: true });
});

function plugin(folder: string, name: string) {
  mkdirSync(join(packages, folder));
  writeFileSync(join(packages, folder, 'package.json'), JSON.stringify({ name }));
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
  plugin('plugin-ios', '@stim-cli/plugin-ios');
  mkdirSync(join(packages, 'plugin-ios', 'lib'));
  mkdirSync(join(packages, 'plugin-ios', 'lib', 'node_modules', 'dep'), { recursive: true });
  writeFileSync(join(packages, 'plugin-ios', '.gitignore'), 'lib\n');
  writeFileSync(join(packages, 'plugin-ios', 'plugin.mjs'), "export { createProjectPlugin } from './lib/ios.mjs';\n");
  writeFileSync(join(packages, 'plugin-ios', 'lib', 'ios.mjs'), 'export const createProjectPlugin = () => ({});\n');
  const dist = join(packages, 'dist');
  mkdirSync(dist);
  writeFileSync(join(dist, 'cli.mjs'), 'export {};\n');
  const before = stimBuildId(dist);

  copyShippedPlugins(packages, dist);
  const copied = stimBuildId(dist);
  expect(readFileSync(join(dist, 'plugins', 'ios', 'lib', 'ios.mjs'), 'utf8')).toContain('createProjectPlugin');
  expect(existsSync(join(dist, 'plugins', 'ios', 'lib', 'node_modules'))).toBe(false);
  expect(existsSync(join(dist, 'plugins', 'ios', '.gitignore'))).toBe(false);
  expect(copied).not.toBe(before);

  writeFileSync(
    join(packages, 'plugin-ios', 'lib', 'ios.mjs'),
    'export const createProjectPlugin = () => ({ ios: {} });\n',
  );
  copyShippedPlugins(packages, dist);
  expect(stimBuildId(dist)).not.toBe(copied);
});

test('shipped plugin contents cannot be interpreted as a second file in the build id', () => {
  plugin('plugin-ios', '@stim-cli/plugin-ios');
  const source = join(packages, 'plugin-ios');
  const dist = join(packages, 'dist');
  mkdirSync(dist);
  writeFileSync(join(dist, 'cli.mjs'), 'export {};\n');
  writeFileSync(join(source, 'a'), 'prefixios/b\0suffix');
  copyShippedPlugins(packages, dist);
  const oneFile = stimBuildId(dist);

  writeFileSync(join(source, 'a'), 'prefix');
  writeFileSync(join(source, 'b'), 'suffix');
  copyShippedPlugins(packages, dist);
  expect(stimBuildId(dist)).not.toBe(oneFile);
});

test('a symbolic link in a shipped plugin fails the build', () => {
  plugin('plugin-ios', '@stim-cli/plugin-ios');
  const source = join(packages, 'plugin-ios');
  const lib = join(source, 'lib');
  mkdirSync(lib);
  symlinkSync(lib, join(source, 'link'), process.platform === 'win32' ? 'junction' : 'dir');

  expect(() => copyShippedPlugins(packages, join(packages, 'dist'))).toThrow(/link.*symbolic link/);
});
