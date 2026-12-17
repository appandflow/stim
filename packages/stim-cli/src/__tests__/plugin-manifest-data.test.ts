import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { vi } from 'vitest';
import { readDoctorReport } from '../commands/doctor.ts';
import { projectRegistry } from '../integrations/projects.ts';
import { reportedCaches } from '../stimd/passes/unowned.ts';
import { NO_PROJECT_REFUSAL, noProjectRefusal } from '../workspace/project.ts';
import { testContext } from './_context.ts';
import { FIXTURE_MARKER, installPlugin, useFixturePlugin } from './_plugin-fixture.ts';

const fixtureSource = { dir: '' };
vi.mock('../integrations/known-plugins.ts', async (actual) =>
  (await import('./_plugin-fixture.ts')).knownWithFixture(await actual()),
);
useFixturePlugin(fixtureSource);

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

test('a folder of a known plugin that is not installed refuses with the command that installs it by its full package', async () => {
  const other = join(home, "the team's plugin");
  setPlugins(other);
  const refusal = {
    code: 'STIM_NO_PROJECT',
    message: `${game} is a Fixture project, which the plugin @stim-cli/plugin-fixture serves, and that plugin is not installed.`,
    remedy: 'Install it with stim plugin add @stim-cli/plugin-fixture, then run this again.',
  };

  expect(projectRegistry.findProjectRoot(join(game, 'scenes'))).toBeNull();
  expect(noProjectRefusal(join(game, 'scenes'))).toEqual(refusal);
  await expect(readDoctorReport(testContext({ projectRoot: game }), undefined, '0.0.0')).rejects.toMatchObject(refusal);
  expect(noProjectRefusal(home)).toBe(NO_PROJECT_REFUSAL);

  installPlugin(home, fixtureSource.dir, '@stim-cli/plugin-fixture');
  setPlugins(other, 'fixture');
  expect(projectRegistry.findProjectRoot(join(game, 'scenes'))).toBe(game);
  expect(noProjectRefusal(join(game, 'scenes'))).toBe(NO_PROJECT_REFUSAL);
});

const FIXTURE_PACKAGE = '@stim-cli/plugin-fixture';
const installDir = () => join(home, 'plugins', '@stim-cli+plugin-fixture@1.0.0');
const editJson = (path: string, edit: (json: Record<string, unknown>) => Record<string, unknown>) =>
  writeFileSync(path, JSON.stringify(edit(JSON.parse(readFileSync(path, 'utf8')))));

test.each([
  {
    entry: 'its short name, with no install',
    setUp: () => 'fixture',
    problem: `${FIXTURE_PACKAGE} is not installed`,
    remedy: () => `Install it with stim plugin add ${FIXTURE_PACKAGE}, then run this again.`,
  },
  {
    entry: 'a pinned version that is not installed',
    setUp: () => `${FIXTURE_PACKAGE}@1.2.0`,
    problem: `${FIXTURE_PACKAGE}@1.2.0 is not installed`,
    remedy: () => `Install it with stim plugin add ${FIXTURE_PACKAGE}@1.2.0, then run this again.`,
  },
  {
    entry: 'an install whose lockfile no longer matches its record',
    setUp: () => {
      const entry = installPlugin(home, fixtureSource.dir, FIXTURE_PACKAGE);
      editJson(join(installDir(), 'install.json'), (record) => ({ ...record, integrity: 'sha512-other' }));
      return entry;
    },
    problem: 'does not hold the integrity',
    remedy: () => `Reinstall it with stim plugin add ${FIXTURE_PACKAGE}@1.0.0, then run this again.`,
  },
  {
    entry: 'an install that speaks a newer project integer than this Stim',
    setUp: () => {
      const entry = installPlugin(home, fixtureSource.dir, FIXTURE_PACKAGE);
      editJson(join(installDir(), 'node_modules', FIXTURE_PACKAGE, 'package.json'), (manifest) => ({
        ...manifest,
        stimPlugin: { kinds: { project: 99 } },
      }));
      return entry;
    },
    problem: 'speaks project 99',
    remedy: () => 'Update Stim with stim engine update, then run this again.',
  },
  {
    entry: 'an install that declares a target this Stim does not know',
    setUp: () => {
      const entry = installPlugin(home, fixtureSource.dir, FIXTURE_PACKAGE);
      editJson(join(installDir(), 'node_modules', FIXTURE_PACKAGE, 'package.json'), (manifest) => ({
        ...manifest,
        stimPlugin: {
          kinds: { project: 2 },
          project: { id: 'fixture', name: 'Fixture', markers: [FIXTURE_MARKER], targets: { tvos: {} } },
        },
      }));
      return entry;
    },
    problem: 'declares "tvos"',
    remedy: () => 'Update Stim with stim engine update, then run this again.',
  },
  {
    entry: 'a plugin directory whose manifest is rejected',
    setUp: () => {
      const dir = join(home, 'fixture-plugin');
      mkdirSync(dir);
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({
          name: FIXTURE_PACKAGE,
          stimPlugin: {
            kinds: { project: 2 },
            project: {
              id: 'fixture',
              name: 'Fixture',
              markers: [FIXTURE_MARKER],
              outputs: [{ dir: 'target', beside: [] }],
            },
          },
        }),
      );
      return dir;
    },
    problem: 'beside',
    remedy: (dir: string) => `Fix the plugin at ${dir}, or take ${dir} out of plugins, then run this again.`,
  },
])(
  "a folder of a known plugin whose plugins entry is rejected, $entry, refuses with the entry's problem and its fix",
  ({ setUp, problem, remedy }) => {
    const entry = setUp();
    setPlugins(entry);

    const refusal = noProjectRefusal(join(game, 'scenes'));

    expect(refusal).toMatchObject({ code: 'STIM_NO_PROJECT', remedy: remedy(entry) });
    expect(refusal.message).toContain(
      `${game} is a Fixture project, which the plugin @stim-cli/plugin-fixture serves, and the plugins entry ${entry} is rejected: `,
    );
    expect(refusal.message).toContain(problem);
  },
);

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
  const labels = () => reportedCaches({}, []).map(({ label }) => label);

  expect(labels()).not.toContain("Engine's cache");
  setPlugins(plugin);
  expect(labels()).toContain("Engine's cache");
});
