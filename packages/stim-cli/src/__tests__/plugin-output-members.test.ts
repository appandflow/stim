import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { getExecutor, resetExecutor, setExecutor } from '../exec.ts';
import { deleteCargoTarget, trimCargoTarget } from '../workspace/cargo-target.ts';
import { installFixturePlugin, LEDGER, OUTPUT_MARKER, setFixturePlugin, useOutputPlugin } from './_output-plugin.ts';

const fixtureSource = { dir: '' };
vi.mock('../integrations/known-plugins.ts', async (actual) =>
  (await import('./_plugin-fixture.ts')).knownWithFixture(
    await actual(),
    (await import('./_output-plugin.ts')).OUTPUT_FIXTURE_OUTPUTS,
  ),
);
const plugin = useOutputPlugin(fixtureSource);

const DAY = 24 * 3_600_000;
let base: string;
let app: string;
let target: string;

function profile(path: string): void {
  const dir = join(target, path);
  for (const part of ['.fingerprint', 'deps', 'build', 'incremental']) mkdirSync(join(dir, part), { recursive: true });
  writeFileSync(join(dir, 'deps', 'libx.rlib'), 'x'.repeat(1000));
  writeFileSync(join(dir, '.cargo-lock'), '');
}

function ageTree(path: string, when = new Date(Date.now() - 3 * DAY)): void {
  for (const entry of readdirSync(path, { withFileTypes: true }))
    if (entry.isDirectory()) ageTree(join(path, entry.name), when);
    else utimesSync(join(path, entry.name), when, when);
  utimesSync(path, when, when);
}

/** The fixture project at `app`, with a `target/` of two profiles, `debug` and `release`, both unwritten for days. */
function fixtureProject(options: { ledger?: Record<string, number>; marker?: boolean } = {}): void {
  if (options.marker !== false) writeFileSync(join(app, OUTPUT_MARKER), '');
  profile('debug');
  profile('release');
  if (options.marker === false)
    writeFileSync(join(target, 'CACHEDIR.TAG'), 'Signature: 8a477f597d28d172789f06886806bc55\n');
  else {
    mkdirSync(join(target, 'fixture-receipts'));
    writeFileSync(join(target, 'fixture-receipts', 'r.json'), '{}');
  }
  if (options.ledger) writeFileSync(join(target, LEDGER), JSON.stringify(options.ledger));
  ageTree(target);
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'stim-output-members-')));
  vi.stubEnv('STIM_HOME', join(base, 'home'));
  app = join(base, 'app');
  target = join(app, 'target');
  mkdirSync(target, { recursive: true });
  const real = getExecutor();
  setExecutor({
    ...real,
    runFileQuietAsync: async (file, args, options) =>
      file === 'ps' && args.includes('pid=,args=')
        ? `${process.pid} node test`
        : file === 'ps' && args.includes('pid=,ppid=')
          ? `${process.pid} 1`
          : real.runFileQuietAsync(file, args, options),
    runFileAsync: async (file, args, options) =>
      file === 'lsof' || file === 'ps' ? '' : real.runFileAsync(file, args, options),
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetExecutor();
  rmSync(base, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')('a plugin the plugins setting names (skipped on win32)', () => {
  beforeEach(() => setFixturePlugin(join(base, 'home'), true));

  test("a trim dates the profiles by the plugin's records, read by its module", async () => {
    fixtureProject({ ledger: { release: Date.now() - 1000 } });

    const result = await trimCargoTarget(target, { needBytes: 0 });

    expect(result).toMatchObject({ removed: ['debug'], kept: [] });
    expect(existsSync(join(target, 'release', 'deps', 'libx.rlib'))).toBe(true);
    expect(plugin.calls()).toEqual([`outputUse ${target}`]);
  });

  test('a recent use in its records keeps the target from the whole delete, with the reason the module gives', async () => {
    fixtureProject({ ledger: { debug: Date.now() - 1000 } });

    const result = await deleteCargoTarget(target, { idleMs: DAY });

    expect(result).toMatchObject({ removed: [], kept: ['Fixture used it in that time'] });
    expect(plugin.calls()).toEqual([`outputUse ${target}`]);
  });

  test('the whole delete of its target/ beside the project goes to its cleanOutput, run in the project without the setup ticket', async () => {
    vi.stubEnv('STIM_ACCESS_TICKET', 'ticket');
    fixtureProject();

    const result = await deleteCargoTarget(target, { idleMs: DAY });

    expect(result).toMatchObject({ removed: ['debug'], kept: [] });
    expect(readdirSync(target).toSorted()).toEqual(['fixture-receipts', 'release']);
    expect(plugin.calls()).toEqual([
      `cleanOutput ${target} true ${app} none`,
      `cleanOutput ${target} false ${app} none`,
    ]);
  });

  test('a whole delete that dates no other use leaves the recent records of a plugin installed with stim plugin add to its own cleaner beside the target', async () => {
    writeFileSync(
      join(base, 'home', 'config.json'),
      JSON.stringify({ plugins: [installFixturePlugin(join(base, 'home'))] }),
    );
    fixtureProject({ ledger: { debug: Date.now() - 1000 } });

    const result = await deleteCargoTarget(target, {});

    expect(result).toMatchObject({ removed: ['debug'], kept: [] });
    expect(plugin.calls()).toEqual([
      `cleanOutput ${target} true ${app} none`,
      `cleanOutput ${target} false ${app} none`,
    ]);
  });

  test.each([
    [
      'a project without its package dependency',
      { other: '1.0.0' },
      false,
      false,
      ['the V3 Fixture project beside it'],
    ],
    [
      'a project an earlier plugin serves',
      { 'fixture-core': '1.0.0' },
      true,
      false,
      ['the V3 Fixture project beside it'],
    ],
    ['its own project', { 'fixture-core': '1.0.0' }, false, true, []],
  ] as const)(
    "a plugin's cleaner runs for %s only when that plugin serves it",
    async (_, dependencies, earlier, cleans, kept) => {
      const first = join(base, 'first-plugin');
      mkdirSync(first);
      writeFileSync(
        join(first, 'package.json'),
        JSON.stringify({
          name: 'first-fixture',
          stimPlugin: { kinds: { project: 3 }, project: { id: 'first', name: 'First', markers: ['app.json'] } },
        }),
      );
      const v3 = join(base, 'v3-plugin');
      mkdirSync(v3);
      writeFileSync(join(v3, 'plugin.mjs'), readFileSync(join(fixtureSource.dir, 'plugin.mjs')));
      writeFileSync(
        join(v3, 'package.json'),
        JSON.stringify({
          name: 'v3-fixture',
          stimPlugin: {
            kinds: { project: 3 },
            project: {
              id: 'v3-fixture',
              name: 'V3 Fixture',
              markers: ['app.json'],
              packageDependencies: ['fixture-core'],
              module: 'plugin.mjs',
              outputs: [{ dir: 'target', beside: ['app.json'], deletedWhole: true }],
            },
          },
        }),
      );
      writeFileSync(join(base, 'home', 'config.json'), JSON.stringify({ plugins: earlier ? [first, v3] : [v3] }));
      writeFileSync(join(app, 'app.json'), '{}');
      writeFileSync(join(app, 'package.json'), JSON.stringify({ dependencies }));
      profile('debug');
      ageTree(target);

      const result = await deleteCargoTarget(target, { idleMs: DAY });

      expect(plugin.calls().length > 0).toBe(cleans);
      expect(existsSync(join(target, 'debug'))).toBe(!cleans);
      expect(result.kept).toEqual(kept.map((why) => expect.stringContaining(why)));
    },
  );

  test("a known plugin's package named by its directory gets no members, so its target stays whole and its module never loads", async () => {
    writeFileSync(join(base, 'home', 'config.json'), JSON.stringify({ plugins: [fixtureSource.dir] }));
    fixtureProject({ ledger: { debug: Date.now() - DAY * 3 } });

    const result = await deleteCargoTarget(target, {});

    expect(result).toMatchObject({
      removed: [],
      kept: [
        "Fixture's fixture-ledger.json dates its use, and only the plugin @stim-cli/plugin-fixture's code, which Stim does not load here, reads it",
      ],
    });
    expect(plugin.calls()).toEqual([]);
  });

  test('a Cargo target/ that holds no record of it, and its own target/ in a trim, never load its module', async () => {
    fixtureProject();
    const other = join(base, 'crate', 'target');
    mkdirSync(join(other, 'debug', '.fingerprint'), { recursive: true });
    writeFileSync(join(other, 'debug', '.cargo-lock'), '');
    writeFileSync(join(other, 'CACHEDIR.TAG'), 'Signature: 8a477f597d28d172789f06886806bc55\n');
    ageTree(other);

    expect(await trimCargoTarget(target, { needBytes: 0 })).toMatchObject({ removed: ['debug', 'release'] });
    expect(await deleteCargoTarget(other, { idleMs: DAY })).toMatchObject({ removed: ['debug'], kept: [] });
    expect(plugin.imported()).toBe(false);
  });

  test('a folder Stim recognises as a built-in project never loads it, and its target/ stays', async () => {
    fixtureProject({ ledger: { release: Date.now() - 1000 } });
    writeFileSync(join(app, 'Package.swift'), '');

    const result = await trimCargoTarget(target, { needBytes: 0 });

    expect(result.removed).toEqual([]);
    expect(result.kept).toEqual([
      `Fixture's ${LEDGER} dates its use, and the plugin @stim-cli/plugin-fixture cannot read it: Stim recognises ${app} as a Swift package, where it loads no plugin code`,
    ]);
    expect(plugin.imported()).toBe(false);
  });

  test.each([
    [
      'a module that fails to import',
      `throw new Error('broken');\nexport const createProjectPlugin = () => ({});\n`,
      'its module did not load: the module did not load: broken',
    ],
    [
      'an outputUse that throws',
      `export const createProjectPlugin = () => ({ outputUse() { throw new Error('ledger gone'); } });\n`,
      'its outputUse() failed: ledger gone',
    ],
    [
      'an outputUse of the wrong shape',
      `export const createProjectPlugin = () => ({ outputUse: () => ({ lastUse: { debug: 'soon' } }) });\n`,
      'its outputUse() returned {"lastUse":{"debug":"soon"}}, which is not what it declares',
    ],
    ['a module with no outputUse', `export const createProjectPlugin = () => ({});\n`, 'its module has no outputUse()'],
  ])('%s keeps the target from the trims and the whole delete', async (_, source, why) => {
    plugin.write(source);
    fixtureProject({ ledger: {} });
    const kept = `Fixture's ${LEDGER} dates its use, and the plugin @stim-cli/plugin-fixture cannot read it: ${why}`;

    expect(await trimCargoTarget(target, { needBytes: 0 })).toMatchObject({ removed: [], kept: [kept] });
    expect(await deleteCargoTarget(target, { idleMs: DAY })).toMatchObject({ removed: [], kept: [kept] });
    expect(existsSync(join(target, 'debug', 'deps', 'libx.rlib'))).toBe(true);
  });

  test.each([
    [
      'a dry run that throws',
      `export const createProjectPlugin = () => ({ cleanOutput() { throw new Error('locked'); } });\n`,
      "Fixture's cleaner cannot run, so Stim keeps it: its cleanOutput() failed: locked",
    ],
    [
      'a module with no cleanOutput',
      `export const createProjectPlugin = () => ({});\n`,
      "Fixture's cleaner cannot run, so Stim keeps it: the plugin @stim-cli/plugin-fixture's module has no cleanOutput()",
    ],
  ])('%s keeps the whole target/ beside the project', async (_, source, why) => {
    plugin.write(source);
    fixtureProject();

    expect(await deleteCargoTarget(target, { idleMs: DAY })).toMatchObject({ removed: [], kept: [why] });
    expect(readdirSync(target).toSorted()).toEqual(['debug', 'fixture-receipts', 'release']);
  });

  test('a recent use its module reports with an empty reason still keeps the target, with the default reason', async () => {
    plugin.write(
      `export const createProjectPlugin = () => ({ outputUse: () => ({ lastUse: { debug: Date.now() - 1000 }, recent: '' }) });\n`,
    );
    fixtureProject({ ledger: {} });

    expect(await deleteCargoTarget(target, { idleMs: DAY })).toMatchObject({
      removed: [],
      kept: ['the plugin @stim-cli/plugin-fixture records a use in that time'],
    });
  });

  describe('a whole delete that dates no use, of a shared target/ holding its record', () => {
    test('removes it once the module dates every use a day back', async () => {
      fixtureProject({ marker: false, ledger: { debug: Date.now() - 2 * DAY } });

      expect(await deleteCargoTarget(target, {})).toMatchObject({ kept: [] });
      expect(existsSync(join(target, 'debug', 'deps'))).toBe(false);
      expect(existsSync(join(target, LEDGER))).toBe(false);
      expect(plugin.calls()).toEqual([`outputUse ${target}`]);
    });

    test.each([
      ['a use its records date within a day', null, { debug: Date.now() - 1000 }, 'Fixture used it in that time'],
      [
        'a module that fails to import',
        `throw new Error('broken');\nexport const createProjectPlugin = () => ({});\n`,
        {},
        "Fixture's fixture-ledger.json dates its use, and the plugin @stim-cli/plugin-fixture cannot read it: its module did not load: the module did not load: broken",
      ],
      [
        'a module with no outputUse',
        `export const createProjectPlugin = () => ({});\n`,
        {},
        "Fixture's fixture-ledger.json dates its use, and the plugin @stim-cli/plugin-fixture cannot read it: its module has no outputUse()",
      ],
      [
        'a recent use given in a Map, not a plain object',
        `export const createProjectPlugin = () => ({ outputUse: () => ({ lastUse: new Map([['debug', Date.now() - 1000]]) }) });\n`,
        {},
        `Fixture's fixture-ledger.json dates its use, and the plugin @stim-cli/plugin-fixture cannot read it: its outputUse() returned {"lastUse":{}}, which is not what it declares`,
      ],
    ])('keeps it for %s', async (_, source, ledger, why) => {
      if (source !== null) plugin.write(source);
      fixtureProject({ marker: false, ledger });

      expect(await deleteCargoTarget(target, {})).toMatchObject({ removed: [], kept: [why] });
      expect(existsSync(join(target, 'debug', 'deps', 'libx.rlib'))).toBe(true);
    });
  });

  test('a clean that fails after its dry run fails the delete, since what it removed is not known', async () => {
    plugin.write(`export const createProjectPlugin = () => ({
  cleanOutput: (dir, { dryRun }) => {
    if (!dryRun) throw new Error('crashed');
    return { status: 'ok', remove: [dir + '/debug'], kept: [], held: [] };
  },
});\n`);
    fixtureProject();

    await expect(deleteCargoTarget(target, { idleMs: DAY })).rejects.toThrow(
      "Fixture's clean ended without a report: its cleanOutput() failed: crashed; what it removed is not known",
    );
  });
});

describe.skipIf(process.platform === 'win32')('a known plugin that is not installed (skipped on win32)', () => {
  beforeEach(() => setFixturePlugin(join(base, 'home'), false));

  test('its target/ stays whole and its module never loads', async () => {
    fixtureProject({ ledger: { release: Date.now() - 1000 } });
    const unread =
      "Fixture's fixture-ledger.json dates its use, and only the plugin @stim-cli/plugin-fixture's code, which Stim does not load here, reads it";

    expect(await trimCargoTarget(target, { needBytes: 0 })).toMatchObject({ removed: [], kept: [unread] });
    expect(await deleteCargoTarget(target, { idleMs: DAY })).toMatchObject({ removed: [], kept: [unread] });
    rmSync(join(target, LEDGER));
    ageTree(target);
    expect(await deleteCargoTarget(target, { idleMs: DAY })).toMatchObject({
      removed: [],
      kept: [expect.stringContaining('which the plugin @stim-cli/plugin-fixture declares')],
    });
    expect(plugin.imported()).toBe(false);
  });
});
