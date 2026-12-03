import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pluginInstallFolder, pluginPackageDir } from '@stim-cli/core/state';
import { afterAll, afterEach, beforeAll, beforeEach } from 'vitest';
import type { ProjectPluginOutput } from '../project-plugin.ts';
import { installPlugin } from './_plugin-fixture.ts';

export const OUTPUT_MARKER = 'fixture.cfg';
export const LEDGER = 'fixture-ledger.json';

/** The outputs the fixture's manifest declares, for `knownWithFixture` when the plugin is off. */
export const OUTPUT_FIXTURE_OUTPUTS: ProjectPluginOutput[] = [
  { dir: 'target', beside: [OUTPUT_MARKER], deletedWhole: true, ownedEntries: ['fixture-receipts'], useRecord: LEDGER },
];

/** A module that records when it is imported and when its top-level doctor and each output member run, in `files`. */
const recordingModule: string = `
import { appendFileSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const files = JSON.parse(process.env.STIM_TEST_OUTPUT_FILES);
writeFileSync(files.imported, '');
export const createProjectPlugin = (host) => ({
  ios: { build: () => ({ argv: ['/bin/true'], env: {} }), result: () => ({ app: null, diagnostics: [] }) },
  async doctor() {
    const { stdout } = await host.exec('/bin/sh', ['-c', 'pwd; echo "\${STIM_ACCESS_TICKET-none}"'], { timeoutMs: 10000 });
    appendFileSync(files.calls, 'doctor ' + stdout.trim().split('\\n').join(' ') + '\\n');
    return [{ code: 'fixture-tools', level: 'cost', title: 'Fixture tools are missing', detail: 'no fixture-cli', fix: null }];
  },
  outputUse(dir) {
    appendFileSync(files.calls, 'outputUse ' + dir + '\\n');
    return { lastUse: JSON.parse(readFileSync(join(dir, '${LEDGER}'), 'utf8')), recent: 'Fixture used it in that time' };
  },
  async cleanOutput(dir, { dryRun }) {
    const { stdout } = await host.exec('/bin/sh', ['-c', 'pwd; echo "\${STIM_ACCESS_TICKET-none}"'], { timeoutMs: 10000 });
    appendFileSync(files.calls, 'cleanOutput ' + dir + ' ' + dryRun + ' ' + stdout.trim().split('\\n').join(' ') + '\\n');
    const remove = [join(dir, 'debug')];
    if (!dryRun) for (const path of remove) rmSync(path, { recursive: true, force: true });
    return { status: 'ok', remove, kept: [{ path: join(dir, 'fixture-receipts'), why: 'records' }], held: [] };
  },
});
`;

/** The plugin source `useOutputPlugin` made, and the package folders `setFixturePlugin` installed it into. */
let source = '';
const installs: string[] = [];

/**
 * The source of `@stim-cli/plugin-fixture` at `fixture.dir`, whose manifest declares a Cargo-shaped `target/` beside
 * `fixture.cfg` with the use record `fixture-ledger.json`, an iOS target unless `targets` replaces it, and whose module
 * (`write`, `recordingModule` by default) can be rewritten per test, in the source and in every install of it.
 * `imported()` tells whether a worker imported the module, and `calls()` lists the member calls it recorded.
 */
export function useOutputPlugin(
  fixture: { dir: string },
  targets: Record<string, unknown> = { ios: {} },
): {
  write: (source: string) => void;
  imported: () => boolean;
  calls: () => string[];
} {
  let files = { imported: '', calls: '' };
  const write = (module: string) => {
    for (const dir of [fixture.dir, ...installs.filter((install) => existsSync(install))])
      writeFileSync(join(dir, 'plugin.mjs'), module);
  };
  beforeAll(() => {
    fixture.dir = realpathSync(mkdtempSync(join(tmpdir(), 'stim-output-plugin-')));
    source = fixture.dir;
    files = { imported: join(fixture.dir, 'records', 'imported'), calls: join(fixture.dir, 'records', 'calls') };
    writeFileSync(
      join(fixture.dir, 'package.json'),
      JSON.stringify({
        name: '@stim-cli/plugin-fixture',
        version: '1.0.0',
        stimPlugin: {
          kinds: { project: 2 },
          project: {
            id: 'fixture',
            name: 'Fixture',
            markers: [OUTPUT_MARKER],
            module: 'plugin.mjs',
            targets,
            outputs: OUTPUT_FIXTURE_OUTPUTS,
          },
        },
      }),
    );
  });
  beforeEach(() => {
    rmSync(join(fixture.dir, 'records'), { recursive: true, force: true });
    mkdirSync(join(fixture.dir, 'records'));
    process.env.STIM_TEST_OUTPUT_FILES = JSON.stringify(files);
    write(recordingModule);
  });
  afterEach(() => {
    delete process.env.STIM_TEST_OUTPUT_FILES;
  });
  afterAll(() => {
    installs.length = 0;
    rmSync(fixture.dir, { recursive: true, force: true });
  });
  return {
    write,
    imported: () => existsSync(files.imported),
    calls: () => (existsSync(files.calls) ? readFileSync(files.calls, 'utf8').trim().split('\n') : []),
  };
}

/**
 * Installs the fixture in the Stim home at `home` as `stim plugin add` installs `@stim-cli/plugin-fixture@1.0.0` and
 * returns that `plugins` entry.
 */
export function installFixturePlugin(home: string): string {
  const entry = installPlugin(home, source, '@stim-cli/plugin-fixture');
  installs.push(
    pluginPackageDir(
      join(home, 'plugins', pluginInstallFolder('@stim-cli/plugin-fixture', '1.0.0')),
      '@stim-cli/plugin-fixture',
    ),
  );
  return entry;
}

/** Installs the fixture and turns it on by its short name (`plugins: ["fixture"]`), or leaves `plugins` unset, in `home`. */
export function setFixturePlugin(home: string, on: boolean): void {
  mkdirSync(home, { recursive: true });
  if (on) installFixturePlugin(home);
  writeFileSync(join(home, 'config.json'), JSON.stringify(on ? { plugins: ['fixture'] } : {}));
}
