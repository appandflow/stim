import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach } from 'vitest';
import type { ProjectPluginOutput } from '../project-plugin.ts';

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

/**
 * A plugin Stim ships, `@stim-cli/plugin-fixture`, whose manifest declares a Cargo-shaped `target/` beside `fixture.cfg`
 * with the use record `fixture-ledger.json`, an iOS target unless `targets` replaces it, and whose module (`write`,
 * `recordingModule` by default) can be rewritten per test. A test file routes `../shipped-plugins.ts` to `shipped.dir`
 * with `vi.mock`. `imported()` tells whether a worker imported the module, and `calls()` lists the member calls it
 * recorded.
 */
export function useOutputPlugin(
  shipped: { dir: string },
  targets: Record<string, unknown> = { ios: {} },
): {
  write: (source: string) => void;
  imported: () => boolean;
  calls: () => string[];
} {
  let files = { imported: '', calls: '' };
  beforeAll(() => {
    shipped.dir = realpathSync(mkdtempSync(join(tmpdir(), 'stim-output-plugin-')));
    files = { imported: join(shipped.dir, 'records', 'imported'), calls: join(shipped.dir, 'records', 'calls') };
    writeFileSync(
      join(shipped.dir, 'package.json'),
      JSON.stringify({
        name: '@stim-cli/plugin-fixture',
        version: '1.0.0',
        files: ['plugin.mjs'],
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
    rmSync(join(shipped.dir, 'records'), { recursive: true, force: true });
    mkdirSync(join(shipped.dir, 'records'));
    process.env.STIM_TEST_OUTPUT_FILES = JSON.stringify(files);
    writeFileSync(join(shipped.dir, 'plugin.mjs'), recordingModule);
  });
  afterEach(() => {
    delete process.env.STIM_TEST_OUTPUT_FILES;
  });
  afterAll(() => rmSync(shipped.dir, { recursive: true, force: true }));
  return {
    write: (source) => writeFileSync(join(shipped.dir, 'plugin.mjs'), source),
    imported: () => existsSync(files.imported),
    calls: () => (existsSync(files.calls) ? readFileSync(files.calls, 'utf8').trim().split('\n') : []),
  };
}

/** Turns the shipped fixture on (`plugins: ["fixture"]`) or leaves `plugins` unset, in the Stim home at `home`. */
export function setFixturePlugin(home: string, on: boolean): void {
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'config.json'), JSON.stringify(on ? { plugins: ['fixture'] } : {}));
}
