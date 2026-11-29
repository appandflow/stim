import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';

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
