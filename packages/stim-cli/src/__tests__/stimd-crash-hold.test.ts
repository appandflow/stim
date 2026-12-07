import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { autoUpdateOn, autoUpdateTarget, checkForUpdate, observedUpdate, updateCheckMs } from '../stimd/auto-update.ts';
import { crashLoop, keptBoots, type Boot } from '@stim-cli/core/state';
import { resetExecutor, setExecutor, type ExecOptions } from '../exec.ts';
import { loadConfig } from '../workspace/config.ts';
import { classifyFailure, crashLoopAction } from '../stimd/crash-hold.ts';

const MINUTE = 60_000;
const now = 100 * MINUTE;
const boot = (minutesAgo: number, build = 'b', abnormal = true, home?: string, cause?: Boot['cause']): Boot => ({
  at: now - minutesAgo * MINUTE,
  build,
  pid: 1,
  ...(abnormal ? { abnormal: true as const } : {}),
  ...(home ? { home, cause: 'home' as const } : {}),
  ...(cause ? { cause } : {}),
});

describe('crash counter', () => {
  it.each([
    ['three abnormal exits of the build within 10 minutes', [boot(9), boot(5), boot(1)], true],
    ['one of the three exits is older than 10 minutes', [boot(11), boot(5), boot(1)], false],
    [
      'clean boots between abnormal ones do not erase them',
      [boot(9), boot(8, 'b', false), boot(5), boot(4, 'b', false), boot(1), boot(0.5, 'b', false)],
      true,
    ],
    ['abnormal exits of another build do not count against this one', [boot(5, 'a'), boot(3), boot(1)], false],
  ])('%s', (_name, boots, looping) => {
    expect(crashLoop(keptBoots(boots, now), 'b', now) !== null).toBe(looping);
  });

  it('keeps the newest 20 recent boots, plus the abnormal one they pushed out, and the last 10 abnormal boots of any age', () => {
    const clean = Array.from({ length: 25 }, (_, index) => boot(index * 0.25, 'b', false));
    expect(keptBoots([boot(9.5), ...clean], now)).toHaveLength(21);
    const old = Array.from({ length: 12 }, (_, index) => boot(60 + index));
    expect(keptBoots(old, now)).toHaveLength(10);
  });

  it('counts boots of unknown cause only toward a higher threshold, and never as the build', () => {
    const unknown = (minutes: number) => boot(minutes, 'b', true, undefined, 'unknown');
    expect(crashLoop([unknown(5), unknown(4), unknown(3), unknown(2)], 'b', now)).toBeNull();
    expect(crashLoop([unknown(5), unknown(4), unknown(3), unknown(2), unknown(1)], 'b', now)).toMatchObject({
      count: 5,
      unknownOnly: true,
      engineCaused: false,
    });
    expect(crashLoop([unknown(5), unknown(4), boot(2), boot(1)], 'b', now)).toBeNull();
  });

  it('holds until the abnormal boot that makes it three leaves the window, and says whether the build is to blame', () => {
    const loop = crashLoop([boot(9), boot(5), boot(4), boot(1)], 'b', now);
    expect(loop).toMatchObject({ count: 4, until: now - 5 * MINUTE + 10 * MINUTE, engineCaused: true });
    const disk = crashLoop([boot(9, 'b', true, 'disk full'), boot(5), boot(1)], 'b', now);
    expect(disk).toMatchObject({ count: 3, engineCaused: false, home: 'disk full' });
  });
});

describe('crash-loop rollback decision', () => {
  const homes = [
    { home: '/h/.stim', schema: 1, by: '1.50.0' },
    { home: '/h/.stim/machine', schema: 1, by: '1.50.0' },
  ];

  it('goes back to previous when it reads every claimed home and the machine root', () => {
    expect(crashLoopAction({ version: '1.51.0', previous: { dir: 'aaaaaaaaaaaa', schema: 1 }, homes })).toEqual({
      rollback: 'aaaaaaaaaaaa',
    });
  });

  it('stops with the schema remedy when the bad build migrated a home past what previous reads', () => {
    const migrated = [...homes, { home: '/w/home', schema: 2, by: '1.51.0' }];
    expect(
      crashLoopAction({ version: '1.51.0', previous: { dir: 'aaaaaaaaaaaa', schema: 1 }, homes: migrated }),
    ).toEqual({
      stop: 'engine 1.51.0 crashes and home /w/home was migrated to schema 2 by it; run stim engine rollback --restore-state or stim engine update',
    });
  });

  it('stops when the engine has no previous build', () => {
    expect(crashLoopAction({ version: '1.51.0', previous: null, homes })).toHaveProperty('stop');
  });
});

describe('engine.autoUpdate', () => {
  it.each([
    ['an engine Stim Desktop installed', 'auto', 'install:desktop', false, true],
    ['an engine a service runs', 'auto', 'install:machine', true, true],
    ['a plain global npm install', 'auto', 'install:machine', false, false],
    ['the setting turned on for a plain install', 'on', 'install:machine', false, true],
    ['the unset default for a Desktop install a service runs', undefined, 'install:desktop', true, false],
  ])('%s', (_name, setting, installedBy, service, on) => {
    expect(autoUpdateOn(setting, installedBy, service)).toBe(on);
  });
});

describe('engine.updateCheckMinutes', () => {
  it.each([
    ['the unset default', null, 1440],
    ['a set interval', { engine: { updateCheckMinutes: 30 } }, 30],
    ['an interval below the floor', { engine: { updateCheckMinutes: 5 } }, 1440],
    ['a value that is not a number', { engine: { updateCheckMinutes: 'often' } }, 1440],
  ])('%s', (_name, config, minutes) => {
    expect(updateCheckMs(config)).toBe(minutes * 60_000);
  });
});

describe('automatic update target', () => {
  const privateRegistry = 'https://fixture-user:fixture-placeholder@npm.example.test/';
  const packument = (tags: { latest?: string; next?: string }, versions: string[]) => ({
    'dist-tags': tags,
    versions: Object.fromEntries(versions.map((version) => [version, {}])),
  });
  const published = ['2.4.0', '2.5.0', '2.6.0-next.2', '3.0.0-next.1', '3.0.0', '3.1.0'];
  it.each<[string, 'latest' | 'next', { latest?: string; next?: string }, string, string | null, string | null]>([
    ['moves to a tip in the same major', 'latest', { latest: '2.5.0' }, '2.4.0', '2.5.0', null],
    [
      'stops at the newest stable of its major when latest is a new major',
      'latest',
      { latest: '3.1.0' },
      '2.4.0',
      '2.5.0',
      '3.1.0',
    ],
    [
      'takes a prerelease of its major on next',
      'next',
      { next: '3.0.0-next.1' },
      '2.5.0',
      '2.6.0-next.2',
      '3.0.0-next.1',
    ],
    ['reports the new major with nothing newer in its own', 'latest', { latest: '3.1.0' }, '2.5.0', null, '3.1.0'],
  ])('%s', (_name, channel, tags, current, target, newerMajor) => {
    expect(autoUpdateTarget(packument(tags, published), channel, current)).toEqual({ target, newerMajor });
  });

  it.each([
    [false, '2.5.0: staged; 3.1.0 is a new major, which stim engine update moves to'],
    [true, '2.5.0 is at or below 2.5.0, which crash-looped'],
  ])('checks the rollback major for bad builds (same-major crash: %s)', async (sameMajor, message) => {
    const root = mkdtempSync(join(tmpdir(), 'stim-auto-update-'));
    const build = 'aaaaaaaaaaaa';
    const registry = sameMajor ? privateRegistry : 'https://registry.npmjs.org/';
    const runFileAsync = vi.fn<(command: string, args: string[], options: ExecOptions) => Promise<string>>(
      async (command, args) => {
        if (command !== 'npm') return 'staged';
        if (args[0] === 'config') return registry;
        return JSON.stringify({ 'dist-tags': { latest: '3.1.0' }, versions: published });
      },
    );
    setExecutor({ runFileAsync, runFileQuiet: () => null, runQuiet: () => null });
    try {
      writeFileSync(
        join(root, 'current.json'),
        JSON.stringify({ format: 1, dir: build, version: '2.4.0', channel: 'latest', pinned: false }),
      );
      writeFileSync(
        join(root, 'state.json'),
        JSON.stringify({
          format: 1,
          installed: [],
          bad: ['3.0.0', ...(sameMajor ? ['2.5.0'] : [])].map((version) => ({ version })),
        }),
      );
      expect(await checkForUpdate({ root, build }, 'fixture', { npm_config_registry: registry })).toBe(message);
      const viewArgs = runFileAsync.mock.calls[1]?.[1];
      expect(viewArgs?.join(' ') === 'view stim@latest dist-tags versions --json').toBe(true);
      expect(Object.keys(runFileAsync.mock.calls[1]?.[2].env ?? {})).toEqual(['PATH']);
      expect(observedUpdate(root, 'latest')).toMatchObject({ version: '3.1.0', publicRegistry: !sameMajor });
      expect(readFileSync(join(root, 'update-check.json'), 'utf8').includes(registry)).toBe(false);
      const selectorCalls = runFileAsync.mock.calls
        .filter(([command]) => command === process.execPath)
        .map(([, args]) => args);
      expect(selectorCalls).toEqual(
        sameMajor
          ? []
          : [[join(root, build, 'dist', 'engine-select.mjs'), '--release', '2.5.0', '--set-by', 'auto-update']],
      );
    } finally {
      resetExecutor();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('checks a next-only registry even when npm config fails', async () => {
    const root = mkdtempSync(join(tmpdir(), 'stim-auto-update-'));
    const build = 'aaaaaaaaaaaa';
    const runFileAsync = async (command: string, args: string[]) => {
      if (command !== 'npm') return 'staged';
      if (args[0] === 'config') throw new Error(`npm config failed for ${privateRegistry}`);
      if (args.join(' ') !== 'view stim@next dist-tags versions --json') throw new Error('no matching tag');
      return JSON.stringify({ 'dist-tags': { next: '2.6.0-next.2' }, versions: published });
    };
    setExecutor({ runFileAsync, runFileQuiet: () => null, runQuiet: () => null });
    try {
      writeFileSync(
        join(root, 'current.json'),
        JSON.stringify({ format: 1, dir: build, version: '2.5.0', channel: 'next' }),
      );
      const message = await checkForUpdate({ root, build }, 'fixture', {}).catch(String);
      expect(message === '2.6.0-next.2: staged').toBe(true);
      expect(observedUpdate(root, 'next')).toMatchObject({ version: '2.6.0-next.2', publicRegistry: false });
      expect(readFileSync(join(root, 'update-check.json'), 'utf8').includes(privateRegistry)).toBe(false);
    } finally {
      resetExecutor();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps registry details out of npm view failures', async () => {
    const root = mkdtempSync(join(tmpdir(), 'stim-auto-update-'));
    const build = 'aaaaaaaaaaaa';
    const runFileAsync = async (_command: string, args: string[]) => {
      if (args[0] === 'view') throw new Error(`npm failed for ${privateRegistry}`);
      return privateRegistry;
    };
    setExecutor({ runFileAsync, runFileQuiet: () => null, runQuiet: () => null });
    try {
      writeFileSync(
        join(root, 'current.json'),
        JSON.stringify({ format: 1, dir: build, version: '2.4.0', channel: 'latest' }),
      );
      const message = await checkForUpdate({ root, build }, 'fixture', {}).catch(String);
      expect(message === 'Error: Could not check for engine updates through npm').toBe(true);
    } finally {
      resetExecutor();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('failure classification', () => {
  const home = mkdtempSync(join(tmpdir(), 'stim-classify-'));
  afterAll(() => rmSync(home, { recursive: true, force: true }));
  const fault = (code: string, path?: string, extra: object = {}) =>
    Object.assign(new Error(`${code} failed`), { code, ...(path ? { path } : {}), ...extra });

  it.each<[string, unknown, string]>([
    ['a config.json that does not parse', fault('STIM_CONFIG_CORRUPT'), 'home'],
    ['a full disk under the home', fault('ENOSPC', join(home, 'run', 'x.tmp')), 'home'],
    ['a full disk elsewhere, such as the temp volume', fault('ENOSPC', '/private/tmp/x'), 'engine'],
    ['a full disk with no path', fault('ENOSPC'), 'engine'],
    ['EPERM on a state file in the home', fault('EPERM', join(home, 'config.json')), 'home'],
    ['a sibling directory that only shares the home path as a prefix', fault('EACCES', `${home}-agent/x`), 'engine'],
    ['a claim another stimd holds', fault('STIM_CLAIM_REFUSED'), 'refusal'],
    ['a socket another process answers on', fault('socket-refused'), 'refusal'],
    [
      'a socket denied outside the home',
      fault('EACCES', undefined, { syscall: 'listen', address: '/x/s.sock' }),
      'refusal',
    ],
    ['an uncaught error of the build', new Error('boom'), 'engine'],
  ])('%s', (_name, error, kind) => {
    expect(classifyFailure(error, home).kind).toBe(kind);
  });

  it('names the failing path for a full disk, and finds a path through a symlink', () => {
    const link = join(tmpdir(), `stim-classify-link-${process.pid}`);
    symlinkSync(home, link);
    try {
      expect(classifyFailure(fault('ENOSPC', join(link, 'run', 'x')), home)).toMatchObject({
        kind: 'home',
        remedy: expect.stringContaining(join(link, 'run', 'x')),
      });
    } finally {
      rmSync(link);
    }
  });

  it('keeps the whole repair command of a corrupt config at any path length', () => {
    const dir = join(home, 'Repair the file', 'x'.repeat(200));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'config.json'), `[${' '.repeat(300)}`);
    let error: unknown;
    try {
      loadConfig(dir);
    } catch (caught) {
      error = caught;
    }
    const path = join(dir, 'config.json');
    expect(classifyFailure(error, home)).toMatchObject({
      kind: 'home',
      remedy: expect.stringContaining(`mv "${path}" "${path}.broken"`),
    });
  });
});
