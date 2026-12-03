import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { getExecutor, resetExecutor, setExecutor } from '../exec.ts';
import { deleteCargoTarget, trimCargoTarget } from '../workspace/cargo-target.ts';
import { installKnownPlugin } from './_plugin-fixture.ts';

const GODOT_PLUGIN_DIR = fileURLToPath(new URL('../../../plugin-godot', import.meta.url));

let base: string;
let home: string;
let godot: string;
let outside: string;

function plugins(entries: string[]): void {
  writeFileSync(join(home, 'config.json'), JSON.stringify({ plugins: entries }));
}

/** A Godot project's `.godot` as Godot 4 leaves it after an import and an export, plus a C# build and a shader cache. */
function godotProject(): void {
  const app = join(base, 'game');
  godot = join(app, '.godot');
  mkdirSync(app);
  writeFileSync(join(app, 'project.godot'), 'config_version=5\n');
  for (const dir of ['imported', 'exported/133200997', 'shader_cache/x', 'mono/temp/bin', 'editor'])
    mkdirSync(join(godot, dir), { recursive: true });
  writeFileSync(join(godot, 'imported', 'icon.svg-1.ctex'), 'x'.repeat(1000));
  writeFileSync(join(godot, 'mono', 'temp', 'bin', 'Game.dll'), 'x');
  writeFileSync(join(godot, 'export_credentials.cfg'), '[preset.0]\nkeystore/release_password="secret"\n');
  writeFileSync(join(godot, 'editor', 'project_metadata.cfg'), '[recent_files]\n');
  writeFileSync(join(godot, 'uid_cache.bin'), 'x');
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'stim-godot-output-')));
  home = join(base, 'home');
  mkdirSync(home);
  vi.stubEnv('STIM_HOME', home);
  outside = join(base, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'keep'), '');
  godotProject();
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

describe.skipIf(process.platform === 'win32')('the .godot folder of a Godot project (skipped on win32)', () => {
  test('with the plugin installed, the whole delete goes to its cleaner, which removes only what Godot regenerates and never follows a link', async () => {
    plugins([installKnownPlugin('godot', home)]);
    rmSync(join(godot, 'shader_cache'), { recursive: true });
    symlinkSync(outside, join(godot, 'shader_cache'));

    expect(await trimCargoTarget(godot, { needBytes: Number.MAX_SAFE_INTEGER, incremental: 'all' })).toMatchObject({
      removed: [],
    });
    const result = await deleteCargoTarget(godot, {});

    expect(result).toMatchObject({ removed: ['imported', 'exported', 'mono'], kept: [] });
    expect(readdirSync(godot).toSorted()).toEqual([
      'editor',
      'export_credentials.cfg',
      'shader_cache',
      'uid_cache.bin',
    ]);
    expect(readdirSync(join(godot, 'editor'))).toEqual(['project_metadata.cfg']);
    expect(readdirSync(outside)).toEqual(['keep']);
  });

  test.each([
    {
      case: 'the canonical form',
      file: 'project.godot',
      text: '[editor]\n\nimport/reimport_missing_imported_files=false\n',
    },
    {
      case: 'a spaced form',
      file: 'project.godot',
      text: '[editor]\n  import/reimport_missing_imported_files = false\n',
    },
    {
      case: 'a trailing comment',
      file: 'project.godot',
      text: '[editor]\nimport/reimport_missing_imported_files=false ; off\n',
    },
    {
      case: 'the key in override.cfg only',
      file: 'override.cfg',
      text: '[editor]\nimport/reimport_missing_imported_files=0\n',
    },
    { case: 'an unreadable project.godot', file: 'project.godot', text: 'config_version=5\n', mode: 0 },
    { case: 'neither file mentioning it', file: 'override.cfg', text: '[display]\nwindow/size/mode=2\n', keeps: false },
  ])(
    'the cleaner keeps imported/ only when Godot may not rebuild it: $case',
    async ({ file, text, mode, keeps = true }) => {
      plugins([installKnownPlugin('godot', home)]);
      const path = join(godot, '..', file);
      writeFileSync(path, text);
      if (mode !== undefined) chmodSync(path, mode);

      expect(await deleteCargoTarget(godot, {})).toMatchObject({
        removed: keeps ? ['exported', 'shader_cache', 'mono'] : ['imported', 'exported', 'shader_cache', 'mono'],
      });
      expect(existsSync(join(godot, 'imported', 'icon.svg-1.ctex'))).toBe(keeps);
    },
  );

  test.each([
    { case: 'not installed', entries: () => [] },
    { case: 'loaded from its directory', entries: () => [GODOT_PLUGIN_DIR] },
  ])('with the plugin $case, every whole delete keeps the folder whole', async ({ entries }) => {
    plugins(entries());

    const result = await deleteCargoTarget(godot, {});

    expect(result).toMatchObject({
      removed: [],
      kept: [expect.stringContaining('which the plugin @stim-cli/plugin-godot declares')],
    });
    expect(existsSync(join(godot, 'imported', 'icon.svg-1.ctex'))).toBe(true);
    expect(readdirSync(godot).toSorted()).toEqual([
      'editor',
      'export_credentials.cfg',
      'exported',
      'imported',
      'mono',
      'shader_cache',
      'uid_cache.bin',
    ]);
  });
});
