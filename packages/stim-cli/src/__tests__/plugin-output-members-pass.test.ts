import { execFileSync } from 'node:child_process';
import {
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
import * as measure from '../daemon/measure.ts';
import { getExecutor, resetExecutor, setExecutor } from '../exec.ts';
import { saveConfig, upsertProject } from '../workspace/config.ts';
import { getConfigPath } from '@stim-cli/core/state';
import { ensureWorkspaceStorage } from '../workspace/paths.ts';
import * as runningFrom from '../workspace/running-from.ts';
import { recordWorkspaceUse } from '../workspace/workspace-state.ts';
import { testContext } from './_context.ts';
import { OUTPUT_MARKER, useOutputPlugin } from './_output-plugin.ts';

const shipped = vi.hoisted(() => ({ dir: '' }));
vi.mock('../shipped-plugins.ts', () => ({
  shippedPluginDir: (name: string) => (name === 'fixture' ? shipped.dir : null),
  shippedPluginNames: () => ['fixture'],
}));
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
