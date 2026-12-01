import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import { readDoctorReport } from '../commands/doctor.ts';
import { projectRegistry } from '../integrations/projects.ts';
import { reportedCaches } from '../stimd/passes/unowned.ts';
import { NO_PROJECT_REFUSAL, noProjectRefusal } from '../workspace/project.ts';
import { testContext } from './_context.ts';
import { FIXTURE_MARKER, useShippedFixture } from './_shipped-plugin.ts';

const shipped = vi.hoisted(() => ({ dir: '' }));
vi.mock('../shipped-plugins.ts', () => ({
  shippedPluginDir: (name: string) => (name === 'fixture' ? shipped.dir : null),
  shippedPluginNames: () => ['fixture'],
}));
useShippedFixture(shipped);

let home: string;
let game: string;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'stim-plugin-data-')));
  vi.stubEnv('STIM_HOME', home);
  game = join(home, 'game');
  mkdirSync(join(game, 'scenes'), { recursive: true });
  writeFileSync(join(game, FIXTURE_MARKER), '');
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

const setPlugins = (...plugins: string[]) => writeFileSync(join(home, 'config.json'), JSON.stringify({ plugins }));

test('a folder of a shipped plugin that is off refuses with the command that turns it on, keeping the entries already named, quoted for the shell', async () => {
  const other = join(home, "the team's plugin");
  setPlugins(other);
  const refusal = {
    code: 'STIM_NO_PROJECT',
    message: `${game} is a Fixture project, which the plugin @stim-cli/plugin-fixture shipped with Stim serves, and that plugin is not turned on.`,
    remedy: `Turn it on with stim settings set plugins '["${home}/the team'\\''s plugin","fixture"]' --scope machine, then run this again.`,
  };

  expect(projectRegistry.findProjectRoot(join(game, 'scenes'))).toBeNull();
  expect(noProjectRefusal(join(game, 'scenes'))).toEqual(refusal);
  await expect(readDoctorReport(testContext({ projectRoot: game }), undefined, '0.0.0')).rejects.toMatchObject(refusal);
  expect(noProjectRefusal(home)).toBe(NO_PROJECT_REFUSAL);

  setPlugins(other, '@stim-cli/plugin-fixture');
  expect(projectRegistry.findProjectRoot(join(game, 'scenes'))).toBe(game);
  expect(noProjectRefusal(join(game, 'scenes'))).toBe(NO_PROJECT_REFUSAL);
});

test('a plugin directory declares its data only while plugins names it', () => {
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  mkdirSync(join(home, '.cache', 'engine'), { recursive: true });
  const plugin = join(home, 'engine-plugin');
  mkdirSync(plugin);
  writeFileSync(
    join(plugin, 'package.json'),
    JSON.stringify({
      name: 'engine-plugin',
      stimPlugin: {
        kinds: { project: 2 },
        project: {
          id: 'engine',
          name: 'Engine',
          markers: ['engine.cfg'],
          caches: [{ inHome: ['.cache', 'engine'], label: "Engine's cache", note: '' }],
        },
      },
    }),
  );
  const labels = () => reportedCaches({}).map(({ label }) => label);

  expect(labels()).not.toContain("Engine's cache");
  setPlugins(plugin);
  expect(labels()).toContain("Engine's cache");
});
