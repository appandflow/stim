import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { buildCacheRoot, metroCacheRoot } from '@stim-cli/core';
import * as daemonMeasure from '../daemon/measure.ts';
import * as ladder from '../daemon/ladder.ts';
import { runLadderToFree } from '../daemon/passes.ts';
import { measureLevel, runMaintenanceAtLevel } from '../stimd/passes/level-run.ts';
import { saveConfig } from '../workspace/config.ts';
import { testContext } from './_context.ts';

const volume = vi.hoisted(() => ({
  shortRoot: '',
  dev: -1,
  holds(path: unknown, separator: string): boolean {
    return (
      this.shortRoot !== '' &&
      typeof path === 'string' &&
      (path === this.shortRoot || path.startsWith(this.shortRoot + separator))
    );
  },
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const metroStatSync = (path: string, options?: { throwIfNoEntry?: boolean }) => {
    const stats = actual.statSync(path, options);
    return stats && volume.holds(path, sep) ? Object.assign(stats, { dev: volume.dev }) : stats;
  };
  return { ...actual, statSync: metroStatSync, default: { ...actual, statSync: metroStatSync } };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const stat = async (path: string) => {
    const stats = await actual.stat(path);
    return volume.holds(path, sep) ? Object.assign(stats, { dev: volume.dev }) : stats;
  };
  const statfs = async (path: string) => {
    const stats = await actual.statfs(path);
    const bytes = volume.holds(path, sep) ? 1024 ** 3 : 1024 ** 4;
    return Object.assign(stats, { bavail: Math.floor(bytes / stats.bsize) });
  };
  return { ...actual, stat, statfs, default: { ...actual, stat, statfs } };
});

let base: string;

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'stim-metro-volume-')));
  vi.stubEnv('STIM_HOME', join(base, 'home'));
  vi.stubEnv('HOME', join(base, 'home'));
  vi.stubEnv('STIM_DAEMON', 'report');
  vi.stubEnv('STIM_METRO_CACHE', join(base, 'metro'));
  saveConfig({ version: 2, projects: {}, repos: {} });
  vi.spyOn(daemonMeasure, 'measureMemory').mockResolvedValue({
    level: 'normal',
    availableBytes: 8 * 1024 ** 3,
    totalBytes: 16 * 1024 ** 3,
  });
  vi.spyOn(daemonMeasure, 'measureTick').mockImplementation(async (config) => ({
    measurement: {
      disk: await daemonMeasure.measureDisk(config),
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
  }));
});

afterEach(() => {
  volume.shortRoot = '';
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(base, { recursive: true, force: true });
});

test('a short checkout volume counts only for a build requesting headroom there', async () => {
  const project = join(base, 'project');
  mkdirSync(project);
  saveConfig({ version: 2, projects: { [project]: {} }, repos: {} });
  volume.shortRoot = project;
  volume.dev = statSync(base).dev + 1;
  const run = vi.spyOn(ladder, 'runLadder').mockImplementation(async (_input, pressure) => ({ actions: [], pressure }));

  expect((await measureLevel()).level).toBe('normal');
  await runLadderToFree({
    operation: testContext(),
    signal: new AbortController().signal,
    device: volume.dev,
    freeMb: 20 * 1024,
    protectedRoot: project,
  });
  expect(run).toHaveBeenCalledWith(
    expect.objectContaining({ volume: volume.dev }),
    expect.objectContaining({ disk: 'high' }),
  );
  expect((await measureLevel()).level).toBe('normal');
});

test('a Metro cache on a short volume of its own is reclaimed while the build cache on the healthy volume stays', async () => {
  const transform = join(metroCacheRoot(), 'app', 'transform', 'aa');
  const build = join(buildCacheRoot(), 'ios', 'unused');
  const hourAgo = (Date.now() - 2 * 3_600_000) / 1000;
  for (const entry of [transform, build]) {
    mkdirSync(entry, { recursive: true });
    writeFileSync(join(entry, 'file'), 'x');
    utimesSync(entry, hourAgo, hourAgo);
  }
  volume.shortRoot = metroCacheRoot();
  volume.dev = statSync(base).dev + 1;

  const run = await runMaintenanceAtLevel({
    act: true,
    operation: testContext({ env: { ...process.env, CI: undefined, STIM_DAEMON: undefined } }),
  });

  expect(run.pressure.disk).toBe('critical');
  expect(existsSync(transform)).toBe(false);
  expect(existsSync(build)).toBe(true);
});
