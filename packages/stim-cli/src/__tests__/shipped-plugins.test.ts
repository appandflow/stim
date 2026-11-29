import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
