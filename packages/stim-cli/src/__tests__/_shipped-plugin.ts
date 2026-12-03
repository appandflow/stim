import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pluginInstallFolder, pluginPackageDir } from '@stim-cli/core/state';
import { afterAll, afterEach, beforeAll, beforeEach, expect } from 'vitest';
import type { KnownPlugin } from '../integrations/known-plugins.ts';
import type { ProjectPluginOutput } from '../project-plugin.ts';

export const FIXTURE_MARKER = 'fixture.cfg';

const FIXTURE_OUTPUTS: ProjectPluginOutput[] = [
  {
    dir: 'target',
    beside: [FIXTURE_MARKER],
    deletedWhole: true,
    notCopied: 'Fixture refuses a target/ built in another checkout',
    ownedEntries: ['fixture-receipts'],
    keptFiles: ['fixture.lock'],
    unenteredDirs: ['fixture-locks'],
    notProfiles: ['fixture-swept'],
    useRecord: 'fixture-ledger.json',
  },
];

/**
 * A `../integrations/known-plugins.ts` mock whose table also holds `@stim-cli/plugin-fixture`, short name `fixture`,
 * with the marker `fixture.cfg` and the outputs `keepWhole` (by default those `useShippedFixture` declares).
 */
export function knownWithFixture(
  actual: typeof import('../integrations/known-plugins.ts'),
  keepWhole: readonly ProjectPluginOutput[] = FIXTURE_OUTPUTS,
): typeof import('../integrations/known-plugins.ts') {
  const fixture: KnownPlugin = {
    package: '@stim-cli/plugin-fixture',
    name: 'fixture',
    title: 'Fixture',
    markers: [FIXTURE_MARKER],
    keepWhole,
  };
  const KNOWN_PLUGINS = [...actual.KNOWN_PLUGINS, fixture];
  return {
    KNOWN_PLUGINS,
    knownPluginPackage: (name) => KNOWN_PLUGINS.find((known) => known.name === name)?.package ?? null,
  };
}

/**
 * Places the plugin directory `source` in the Stim home `home` as `stim plugin add` installs `pkg@version`, renamed to
 * that package, and returns the `plugins` entry `add` writes for it. The default package is outside `@stim-cli/`.
 */
export function installPlugin(home: string, source: string, pkg = 'stim-plugin-fixture', version = '1.0.0'): string {
  const dir = join(home, 'plugins', pluginInstallFolder(pkg, version));
  const target = pluginPackageDir(dir, pkg);
  rmSync(dir, { recursive: true, force: true });
  cpSync(source, target, { recursive: true, filter: (path) => !['records', 'imported'].includes(basename(path)) });
  const manifest: Record<string, unknown> = JSON.parse(readFileSync(join(target, 'package.json'), 'utf8'));
  writeFileSync(join(target, 'package.json'), JSON.stringify({ ...manifest, name: pkg, version }));
  const integrity = `sha512-${pkg}@${version}`;
  writeFileSync(
    join(dir, 'package-lock.json'),
    JSON.stringify({ packages: { [`node_modules/${pkg}`]: { version, integrity } } }),
  );
  writeFileSync(
    join(dir, 'install.json'),
    JSON.stringify({ package: pkg, version, integrity, installedAt: new Date(0).toISOString() }),
  );
  return `${pkg}@${version}`;
}

/**
 * A plugin Stim ships, `@stim-cli/plugin-fixture`, that no `plugins` entry names: its manifest declares a Cargo-shaped
 * `target/` beside `fixture.cfg`, a cache under `~/.cache/fixture` and an iOS headroom of 17 GB, and its module writes
 * `sentinel` when imported. A test file routes `../shipped-plugins.ts` to `shipped.dir` and
 * `../integrations/known-plugins.ts` to `knownWithFixture` with `vi.mock` and calls this at its top level; every test
 * then proves the table's data applies, and the file ends by asserting the module never loaded.
 */
export function useShippedFixture(shipped: { dir: string }): { sentinel: () => string } {
  let sentinel = '';
  beforeAll(() => {
    shipped.dir = mkdtempSync(join(tmpdir(), 'stim-shipped-fixture-'));
    sentinel = join(shipped.dir, 'imported');
    writeFileSync(
      join(shipped.dir, 'plugin.mjs'),
      `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(sentinel)}, '');\nexport const createProjectPlugin = () => ({});\n`,
    );
    writeFileSync(
      join(shipped.dir, 'package.json'),
      JSON.stringify({
        name: '@stim-cli/plugin-fixture',
        files: ['plugin.mjs'],
        stimPlugin: {
          kinds: { project: 2 },
          project: {
            id: 'fixture',
            name: 'Fixture',
            markers: [FIXTURE_MARKER],
            module: 'plugin.mjs',
            targets: { ios: {} },
            outputs: FIXTURE_OUTPUTS,
            caches: [
              { inHome: ['.cache', 'fixture'], label: "Fixture's shared cache", note: '(when no Fixture build runs)' },
            ],
            headroomGb: { ios: 17 },
          },
        },
      }),
    );
  });
  afterAll(() => {
    expect(existsSync(sentinel)).toBe(false);
    rmSync(shipped.dir, { recursive: true, force: true });
  });
  return { sentinel: () => sentinel };
}

/** The source of the Exact plugin Stim ships, `packages/plugin-exact`. */
export const EXACT_PLUGIN_DIR: string = fileURLToPath(new URL('../../../plugin-exact', import.meta.url));

/**
 * Points `STIM_HOME` at a new home whose `plugins` turns on the shipped Exact plugin, for each test of the file that
 * calls it at its top level.
 */
export function useExactPlugin(): void {
  let home = '';
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'stim-exact-home-'));
    writeFileSync(join(home, 'config.json'), JSON.stringify({ plugins: ['exact'] }));
    process.env.STIM_HOME = home;
  });
  afterEach(() => {
    delete process.env.STIM_HOME;
    rmSync(home, { recursive: true, force: true });
  });
}

/** A `../shipped-plugins.ts` mock that ships the fixture at `shipped.dir` and the real Exact plugin. */
export function shippedFixtureAndExact(shipped: { dir: string }): {
  shippedPluginDir(name: string): string | null;
  shippedPluginNames(): string[];
} {
  return {
    shippedPluginDir: (name) => (name === 'fixture' ? shipped.dir : name === 'exact' ? EXACT_PLUGIN_DIR : null),
    shippedPluginNames: () => ['exact', 'fixture'],
  };
}
