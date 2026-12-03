import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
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
import type { HomePasses } from '../daemon/passes.ts';
import { runDormantReduction } from '../daemon/passes.ts';
import { deleteOutputs } from '../daemon/idle.ts';
import { clearWorkspaceOutputs, collectWorkspaceOutputs } from '../commands/gc/workspaces.ts';
import { runMaintenanceAtLevel } from '../stimd/passes/level-run.ts';
import * as measure from '../daemon/measure.ts';
import { getExecutor, resetExecutor, setExecutor } from '../exec.ts';
import { saveConfig, upsertProject } from '../workspace/config.ts';
import { getConfigPath } from '@stim-cli/core/state';
import { ensureWorkspaceStorage } from '../workspace/paths.ts';
import * as runningFrom from '../workspace/running-from.ts';
import { recordWorkspaceUse } from '../workspace/workspace-state.ts';
import { testContext } from './_context.ts';
import { LEDGER, OUTPUT_MARKER, useOutputPlugin } from './_output-plugin.ts';

const shipped = vi.hoisted(() => ({ dir: '' }));
vi.mock('../shipped-plugins.ts', () => ({
  shippedPluginDir: (name: string) => (name === 'fixture' ? shipped.dir : null),
  shippedPluginNames: () => ['fixture'],
}));
vi.mock('../integrations/known-plugins.ts', async (actual) =>
  (await import('./_shipped-plugin.ts')).knownWithFixture(
    await actual(),
    (await import('./_output-plugin.ts')).OUTPUT_FIXTURE_OUTPUTS,
  ),
);
const plugin = useOutputPlugin(shipped);

const DAY_MS = 86_400_000;
let base: string;

const measured: HomePasses['measured'] = {
  measurement: {
    disk: [{ volume: '/', freeMb: 500_000 }],
    memory: { level: 'normal', availableBytes: 8 * 1024 ** 3, totalBytes: 16 * 1024 ** 3 },
    load1: 0,
    cores: 8,
    bootedSimulators: 0,
    runningEmulators: null,
    interaction: null,
  },
  sims: [],
  simsError: null,
  devices: [],
};

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'stim-output-members-pass-')));
  vi.stubEnv('STIM_HOME', join(base, 'home'));
  vi.stubEnv('HOME', join(base, 'user'));
  mkdirSync(join(base, 'user'), { recursive: true });
  const table = { commands: [{ pid: process.pid, line: 'node' }], cwds: [{ pid: process.pid, path: '/' }] };
  vi.spyOn(runningFrom, 'readRunningProcessesAsync').mockImplementation(async () => table);
  vi.spyOn(runningFrom, 'processReader').mockImplementation(() => async () => runningFrom.othersRunningAsync(table));
  const real = getExecutor();
  setExecutor({
    ...real,
    runFileQuietAsync: async (file, args, opts) =>
      file === 'ps' && args.includes('pid=,ppid=') ? `${process.pid} 1\n` : real.runFileQuietAsync(file, args, opts),
    runFileAsync: async (file, args, opts) =>
      file === 'lsof' || file === 'ps' ? '' : real.runFileAsync(file, args, opts),
  });
  vi.spyOn(measure, 'measureTick').mockResolvedValue(measured);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetExecutor();
  rmSync(base, { recursive: true, force: true });
});

const git = (cwd: string, ...args: string[]) => {
  const when = new Date(Date.now() - 3 * DAY_MS).toISOString();
  execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    env: { ...process.env, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when },
  });
};

function age(path: string, when: Date) {
  if (lstatSync(path).isDirectory()) for (const name of readdirSync(path)) age(join(path, name), when);
  utimesSync(path, when, when);
}

/** A registered, committed checkout idle for three days whose `target/` holds one stale profile; `marker` makes it the fixture's. */
function idleCheckout(name: string, marker: boolean): string {
  const root = join(base, name);
  const target = join(root, 'target');
  mkdirSync(join(target, 'debug', '.fingerprint'), { recursive: true });
  writeFileSync(join(target, 'debug', '.fingerprint', 'unit'), 'x');
  writeFileSync(join(target, 'debug', '.cargo-lock'), '');
  writeFileSync(join(root, '.gitignore'), 'target/\n');
  if (marker) writeFileSync(join(root, OUTPUT_MARKER), '');
  else writeFileSync(join(target, 'CACHEDIR.TAG'), 'Signature: 8a477f597d28d172789f06886806bc55\n');
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'init');
  upsertProject(root, {});
  ensureWorkspaceStorage(root);
  age(base, new Date(Date.now() - 3 * DAY_MS));
  recordWorkspaceUse(root, new Date(Date.now() - 3 * DAY_MS));
  return root;
}

function turnOnFixture(): void {
  const path = getConfigPath();
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')), plugins: ['fixture'] }));
}

const gc = async () =>
  (await runDormantReduction({ act: true, trigger: 'gc', operation: testContext() })).filter(
    (action) => action.kind === 'delete-build-outputs',
  );

describe.skipIf(process.platform === 'win32')('the dormant reduction (skipped on win32)', () => {
  beforeEach(() => saveConfig({ version: 2, projects: {}, repos: {}, idle: { dormantDays: 1, sourceDormantDays: 0 } }));

  test("over a home with no folder the plugin claims, the plugin's module never loads", async () => {
    const root = idleCheckout('crate', false);
    turnOnFixture();

    expect(await gc()).toEqual([expect.objectContaining({ target: root, outcome: 'done' })]);
    expect(plugin.imported()).toBe(false);
  });

  test("an idle fixture project's target/ is cleaned by the plugin's module", async () => {
    const root = idleCheckout('app', true);
    turnOnFixture();
    const target = realpathSync(join(root, 'target'));

    expect(await gc()).toEqual([expect.objectContaining({ target: root, outcome: 'done' })]);
    expect(readdirSync(target)).toEqual([]);
    expect(plugin.calls().map((line) => line.split(' ').slice(0, 3).join(' '))).toEqual([
      `cleanOutput ${target} true`,
      `cleanOutput ${target} false`,
    ]);
  });

  test('with the plugin off, the same target/ stays whole and the module never loads', async () => {
    const root = idleCheckout('app', true);

    expect(await gc()).toEqual([
      expect.objectContaining({
        target: root,
        outcome: 'kept',
        detail: expect.stringContaining('which the plugin @stim-cli/plugin-fixture declares'),
      }),
    ]);
    expect(readdirSync(join(root, 'target'))).toEqual(['debug']);
    expect(plugin.imported()).toBe(false);
  });
});

describe.skipIf(process.platform === 'win32')(
  "the whole deletes that date no use, over a shared target/ holding the plugin's record (skipped on win32)",
  () => {
    /** A registered linked worktree whose tagged `target/` holds the fixture's record dating `debug` two days back. */
    function sharedTarget(): { root: string; target: string } {
      saveConfig({ version: 2, projects: {}, repos: {} });
      const main = join(base, 'main');
      mkdirSync(main);
      writeFileSync(join(main, '.gitignore'), 'target/\n');
      git(main, 'init', '-q', '-b', 'main');
      git(main, 'add', '-A');
      git(main, 'commit', '-q', '-m', 'init');
      git(main, 'worktree', 'add', '-q', '--detach', join(base, 'program'));
      const root = realpathSync(join(base, 'program'));
      upsertProject(root, { isExpo: false });
      ensureWorkspaceStorage(root);
      const target = join(root, 'target');
      mkdirSync(join(target, 'debug', '.fingerprint'), { recursive: true });
      writeFileSync(join(target, 'debug', '.fingerprint', 'unit'), 'x');
      writeFileSync(join(target, 'debug', '.cargo-lock'), '');
      writeFileSync(join(target, 'CACHEDIR.TAG'), 'Signature: 8a477f597d28d172789f06886806bc55\n');
      writeFileSync(join(target, LEDGER), JSON.stringify({ debug: Date.now() - 2 * DAY_MS }));
      age(target, new Date(Date.now() - 3 * DAY_MS));
      recordWorkspaceUse(root, new Date(Date.now() - 3 * DAY_MS));
      turnOnFixture();
      return { root, target };
    }

    const routes = {
      'the idle stage': async ({ target }: { target: string }) => {
        await deleteOutputs([target], undefined, { targets: [target] });
      },
      "gc's lightening": async ({ root }: { root: string }) => {
        const report = await collectWorkspaceOutputs({ olderThan: null, now: Date.now(), lighten: true });
        expect(report.workspaces.find((entry) => entry.projectRoot === root)?.willClear).toBe(true);
        await clearWorkspaceOutputs(
          report,
          { olderThan: null, lighten: true },
          { log: () => {}, error: () => {}, record: () => {}, fail: () => {} },
        );
      },
    };

    test.each([
      ['the idle stage', 'a working module', null, true],
      [
        'the idle stage',
        'a broken module',
        `throw new Error('broken');\nexport const createProjectPlugin = () => ({});\n`,
        false,
      ],
      ['the idle stage', 'a module with no outputUse', `export const createProjectPlugin = () => ({});\n`, false],
      ["gc's lightening", 'a working module', null, true],
      [
        "gc's lightening",
        'a broken module',
        `throw new Error('broken');\nexport const createProjectPlugin = () => ({});\n`,
        false,
      ],
      ["gc's lightening", 'a module with no outputUse', `export const createProjectPlugin = () => ({});\n`, false],
    ] as const)('%s with %s removes the target only after the module dates it', async (route, _, source, removed) => {
      if (source !== null) plugin.write(source);
      const layout = sharedTarget();

      await routes[route](layout);

      expect(readdirSync(layout.target).includes(LEDGER)).toBe(!removed);
      expect(readdirSync(join(layout.target, 'debug')).includes('.fingerprint')).toBe(!removed);
    });
  },
);

describe.skipIf(process.platform === 'win32')('a report or cancelled pass (skipped on win32)', () => {
  beforeEach(() => saveConfig({ version: 2, projects: {}, repos: {}, idle: { dormantDays: 1, sourceDormantDays: 0 } }));

  test("gc's report mode dates the plugin's target through outputUse and never calls cleanOutput", async () => {
    const root = idleCheckout('app', true);
    writeFileSync(join(root, 'target', LEDGER), JSON.stringify({ debug: Date.now() - 2 * DAY_MS }));
    age(join(root, 'target'), new Date(Date.now() - 3 * DAY_MS));
    turnOnFixture();
    const target = realpathSync(join(root, 'target'));

    await runMaintenanceAtLevel({ act: false, operation: testContext(), walkUnknown: false });

    expect(plugin.calls().length).toBeGreaterThan(0);
    expect(plugin.calls().every((line) => line.startsWith(`outputUse ${target}`))).toBe(true);
    expect(readdirSync(join(target, 'debug'))).toContain('.fingerprint');
  });

  test("an abort of the dormant pass stops the plugin's outputUse it is waiting on", async () => {
    const root = idleCheckout('app', true);
    const started = join(base, 'started');
    plugin.write(`import { writeFileSync } from 'node:fs';
export const createProjectPlugin = () => ({
  outputUse: () => {
    writeFileSync(${JSON.stringify(started)}, '');
    return new Promise(() => {});
  },
});\n`);
    writeFileSync(join(root, 'target', LEDGER), '{}');
    age(join(root, 'target'), new Date(Date.now() - 3 * DAY_MS));
    turnOnFixture();
    const controller = new AbortController();

    const pass = runDormantReduction({
      act: false,
      trigger: 'gc',
      operation: testContext({ signal: controller.signal }),
    });
    await vi.waitFor(() => expect(existsSync(started)).toBe(true), { timeout: 5000 });
    controller.abort();

    await expect(pass).rejects.toMatchObject({ name: 'AbortError' });
  });
});
