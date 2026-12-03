import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pluginInstallFolder, pluginPackageDir } from '@stim-cli/core/state';
import { onTestFinished, vi } from 'vitest';
import { installPlugin } from './_shipped-plugin.ts';

const shipped = vi.hoisted(() => ({ dir: '' }));

vi.mock('../shipped-plugins.ts', () => ({
  shippedPluginDir: (name: string) => (name === 'fixture' ? shipped.dir : null),
  shippedPluginNames: () => ['fixture'],
}));

const { readProjectPlugins } = await import('../integrations/plugin-projects.ts');

beforeEach(() => {
  shipped.dir = mkdtempSync(join(tmpdir(), 'stim-shipped-plugin-'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(shipped.dir, { recursive: true, force: true });
});

test('a shipped plugin whose package.json names another package is rejected where its manifest is read', () => {
  mkdirSync(shipped.dir, { recursive: true });
  writeFileSync(
    join(shipped.dir, 'package.json'),
    JSON.stringify({
      name: '@stim-cli/plugin-other',
      stimPlugin: { kinds: { project: 1 }, project: { id: 'fixture', name: 'Fixture', markers: ['fixture.cfg'] } },
    }),
  );
  expect(readProjectPlugins(['fixture'], new Map())).toEqual([
    expect.objectContaining({
      reference: 'fixture',
      project: null,
      problem:
        'The plugin Stim ships as fixture has a package.json named @stim-cli/plugin-other, not @stim-cli/plugin-fixture',
    }),
  ]);
});

test("a malformed shipped manifest reports the manifest reader's error", () => {
  writeFileSync(join(shipped.dir, 'package.json'), '{ broken');
  expect(readProjectPlugins(['fixture'], new Map())).toEqual([
    expect.objectContaining({ project: null, problem: expect.stringContaining('is not valid JSON') }),
  ]);
});

test('a shipped manifest without a name does not report its fallback name as declared', () => {
  writeFileSync(
    join(shipped.dir, 'package.json'),
    JSON.stringify({
      stimPlugin: { kinds: { project: 1 }, project: { id: 'fixture', name: 'Fixture', markers: ['fixture.cfg'] } },
    }),
  );
  expect(readProjectPlugins(['fixture'], new Map())).toEqual([
    expect.objectContaining({ project: expect.objectContaining({ id: 'fixture' }), problem: null }),
  ]);
});

test('an install whose package.json names another package is rejected where its manifest is read', () => {
  const home = mkdtempSync(join(tmpdir(), 'stim-shipped-plugin-home-'));
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  vi.stubEnv('STIM_HOME', home);
  writeFileSync(
    join(shipped.dir, 'package.json'),
    JSON.stringify({
      stimPlugin: { kinds: { project: 1 }, project: { id: 'fixture', name: 'Fixture', markers: ['fixture.cfg'] } },
    }),
  );
  const entry = installPlugin(home, shipped.dir);
  const manifest = join(
    pluginPackageDir(join(home, 'plugins', pluginInstallFolder('stim-plugin-fixture', '1.0.0')), 'stim-plugin-fixture'),
    'package.json',
  );
  writeFileSync(manifest, JSON.stringify({ ...JSON.parse(readFileSync(manifest, 'utf8')), name: 'stim-plugin-other' }));

  expect(readProjectPlugins([entry], new Map())).toEqual([
    expect.objectContaining({
      reference: entry,
      source: 'npm',
      project: null,
      problem: expect.stringContaining('is not stim-plugin-fixture@1.0.0'),
    }),
  ]);
});
