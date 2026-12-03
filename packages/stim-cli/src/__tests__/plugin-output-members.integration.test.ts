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
import { LEDGER, OUTPUT_MARKER, setFixturePlugin, useOutputPlugin } from './_output-plugin.ts';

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

const LIMIT_MS = 750;
const asked = vi.hoisted((): { startup?: number; call?: number }[] => []);
vi.mock('../kit-host.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../kit-host.ts')>();
  return {
    ...actual,
    startKitWorker: (options: Parameters<typeof actual.startKitWorker>[0]) => {
      const call = options.project?.memberTimeoutMs;
      asked.push({ startup: options.timeoutMs, call: typeof call === 'function' ? call() : call });
      return actual.startKitWorker({
        ...options,
        timeoutMs: LIMIT_MS,
        project: options.project && { ...options.project, memberTimeoutMs: LIMIT_MS },
      });
    },
  };
});

const DAY = 24 * 3_600_000;
let base: string;
let app: string;
let target: string;

function ageTree(path: string, when = new Date(Date.now() - 3 * DAY)): void {
  for (const entry of readdirSync(path, { withFileTypes: true }))
    if (entry.isDirectory()) ageTree(join(path, entry.name), when);
    else utimesSync(join(path, entry.name), when, when);
  utimesSync(path, when, when);
}

beforeEach(() => {
  asked.length = 0;
  base = realpathSync(mkdtempSync(join(tmpdir(), 'stim-output-members-')));
  vi.stubEnv('STIM_HOME', join(base, 'home'));
  setFixturePlugin(join(base, 'home'), true);
  app = join(base, 'app');
  target = join(app, 'target');
  mkdirSync(app, { recursive: true });
  writeFileSync(join(app, OUTPUT_MARKER), '');
  for (const part of ['.fingerprint', 'deps']) mkdirSync(join(target, 'debug', part), { recursive: true });
  writeFileSync(join(target, 'debug', 'deps', 'libx.rlib'), 'x');
  writeFileSync(join(target, 'debug', '.cargo-lock'), '');
  ageTree(target);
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

describe.skipIf(process.platform === 'win32')('a plugin module past its time limit (skipped on win32)', () => {
  test.each([
    ['an import that never ends', `while (true) {}\nexport const createProjectPlugin = () => ({});\n`, 'did not load'],
    [
      'an outputUse that never answers',
      `export const createProjectPlugin = () => ({ outputUse: () => new Promise(() => {}) });\n`,
      'its outputUse() failed: the call did not finish',
    ],
  ])('%s keeps the target from the trim', async (_, source, why) => {
    plugin.write(source);
    writeFileSync(join(target, LEDGER), '{}');
    ageTree(target);

    const result = await trimCargoTarget(target, { needBytes: 0 });

    expect(result.removed).toEqual([]);
    expect(result.kept).toEqual([expect.stringContaining(why)]);
    expect(existsSync(join(target, 'debug', 'deps', 'libx.rlib'))).toBe(true);
    expect(asked).toEqual([{ startup: 30_000, call: 30_000 }]);
  });

  test("the dry run and the clean each get the whole budget of Exact's cleaner, and a clean past it fails the delete", async () => {
    plugin.write(`export const createProjectPlugin = () => ({
  cleanOutput: (dir, { dryRun }) =>
    dryRun ? { status: 'ok', remove: [dir + '/debug'], kept: [], held: [] } : new Promise(() => {}),
});\n`);

    await expect(deleteCargoTarget(target, { idleMs: DAY })).rejects.toThrow(
      'its cleanOutput() failed: the call did not finish',
    );
    expect(asked).toEqual([
      { startup: 30_000, call: 240_000 },
      { startup: 30_000, call: 240_000 },
    ]);
  });

  test('a dry run that never answers keeps the whole target/ and stops the program it started', async () => {
    const pidFile = join(base, 'pid');
    plugin.write(`export const createProjectPlugin = (host) => ({
  cleanOutput: async () => {
    void host.exec('/bin/sh', ['-c', ${JSON.stringify(`echo $$ > "${pidFile}"; exec sleep 300`)}], { timeoutMs: 600000 }).catch(() => {});
    return new Promise(() => {});
  },
});\n`);

    const result = await deleteCargoTarget(target, { idleMs: DAY });

    expect(result.removed).toEqual([]);
    expect(result.kept).toEqual([expect.stringContaining('its cleanOutput() failed: the call did not finish')]);
    expect(existsSync(join(target, 'debug', 'deps', 'libx.rlib'))).toBe(true);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    expect(() => process.kill(pid, 0)).toThrow('ESRCH');
  });

  test('an abort of the pass during a dry run stops the delete instead of keeping the target/ for a day', async () => {
    const started = join(base, 'started');
    plugin.write(`import { writeFileSync } from 'node:fs';
export const createProjectPlugin = () => ({
  cleanOutput: () => {
    writeFileSync(${JSON.stringify(started)}, '');
    return new Promise(() => {});
  },
});\n`);
    const controller = new AbortController();

    const deleting = deleteCargoTarget(target, { idleMs: DAY, signal: controller.signal });
    await vi.waitFor(() => expect(existsSync(started)).toBe(true), { timeout: 5000 });
    controller.abort();

    await expect(deleting).rejects.toMatchObject({ name: 'AbortError' });
    expect(existsSync(join(target, 'debug', 'deps', 'libx.rlib'))).toBe(true);
  });
});
