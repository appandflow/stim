import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { exactPluginMismatch, exactPluginSource, goldenExactPlugin } from './exact-plugin.mjs';

const WITH_ADD = 'Commands:\n  add [options] <package>    Install a project plugin\n  list [options]';
const WITHOUT_ADD = 'Commands:\n  list [options]             List the plugins\n  test [options] <plugin>';

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), 'stim-bench-exact-plugin-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(path, value) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}

it.each([
  ['a Stim that bundles it', true, WITH_ADD, undefined, { source: 'bundled', version: '1.0.0' }],
  ['a Stim with plugin add, at the default pin', false, WITH_ADD, undefined, { source: 'npm', version: '1.0.0' }],
  ['a Stim with plugin add, at an explicit pin', false, WITH_ADD, '1.2.3', { source: 'npm', version: '1.2.3' }],
  [
    'a Stim with neither, whose Exact support is built in',
    false,
    WITHOUT_ADD,
    '1.2.3',
    { source: 'builtin', version: null },
  ],
])('the Exact golden takes the plugin from %s', (_, bundled, pluginHelp, pinned, expected) => {
  const stimPackage = scratch();
  if (bundled) write(join(stimPackage, 'dist', 'plugins', 'exact', 'package.json'), { version: '1.0.0' });
  expect(exactPluginSource({ stimPackage, pluginHelp, pinned })).toEqual({
    package: '@stim-cli/plugin-exact',
    ...expected,
  });
});

function npmGolden(plugins) {
  const directory = scratch();
  const home = join(directory, 'golden-stim-home');
  const plugin = { package: '@stim-cli/plugin-exact', source: 'npm', version: '1.0.0' };
  write(join(home, 'plugins', '@stim-cli+plugin-exact@1.0.0', 'install.json'), { integrity: 'sha512-a' });
  write(join(home, 'config.json'), { plugins });
  return { directory, plugin, recorded: goldenExactPlugin(home, plugin) };
}

it('a prepared golden whose plugins setting still turns its install on passes', () => {
  const { directory, plugin, recorded } = npmGolden(['@stim-cli/plugin-exact@1.0.0']);
  expect(recorded).toMatchObject({ integrity: 'sha512-a' });
  expect(exactPluginMismatch(directory, recorded, plugin)).toBeNull();
});

it.each([
  ['its plugins setting was cleared', [], (plugin) => plugin, /plugins setting is \[\]/],
  ['its plugins setting names the bundled copy', ['exact'], (plugin) => plugin, /plugins setting is \["exact"\]/],
  [
    'dispatch pins another version than prepare',
    ['@stim-cli/plugin-exact@1.0.0'],
    (plugin) => ({ ...plugin, version: '1.1.0' }),
    /no install of @stim-cli\/plugin-exact@1\.1\.0/,
  ],
])('a golden is refused with the steps to prepare it again when %s', (_, plugins, select, reason) => {
  const { directory, plugin, recorded } = npmGolden(plugins);
  const message = exactPluginMismatch(directory, recorded, select(plugin));
  expect(message).toMatch(reason);
  expect(message).toContain(`delete ${join(directory, 'READY.json')} and ${join(directory, 'golden-stim-home')}`);
});

it('a golden prepared before READY.json recorded the plugin is refused', () => {
  const { directory, plugin } = npmGolden(['@stim-cli/plugin-exact@1.0.0']);
  expect(exactPluginMismatch(directory, undefined, plugin)).toMatch(/READY\.json records no Exact plugin/);
});
