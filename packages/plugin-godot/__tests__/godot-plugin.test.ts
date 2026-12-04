import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProjectPluginHost } from 'stim/plugin';
import type * as GodotPlugin from '../src/godot-plugin.ts';

const built = (file: string) => import(new URL(`../dist/${file}`, import.meta.url).href);
const { createProjectPlugin }: typeof GodotPlugin = await built('godot-plugin.mjs');

let root: string;
let project: string;
let bin: string;
const saved = {
  HOME: process.env.HOME,
  XDG_DATA_HOME: process.env.XDG_DATA_HOME,
  APPDATA: process.env.APPDATA,
  PATH: process.env.PATH,
};

/** Where Godot's editor installs the export templates of `version` on this OS. */
function templatesOf(version: string): string {
  const home = join(root, 'home');
  if (process.platform === 'darwin')
    return join(home, 'Library', 'Application Support', 'Godot', 'export_templates', version);
  if (process.platform === 'win32') return join(home, 'AppData', 'Roaming', 'Godot', 'export_templates', version);
  return join(home, '.local', 'share', 'godot', 'export_templates', version);
}

function installTemplates(version: string, files: string[]): void {
  mkdirSync(templatesOf(version), { recursive: true });
  for (const file of files) writeFileSync(join(templatesOf(version), file), '');
}

function godotPrints(version: string): void {
  writeFileSync(join(bin, 'godot'), `#!/bin/sh\n[ "$1" = --version ] && echo ${version}\n`);
  chmodSync(join(bin, 'godot'), 0o755);
}

function presets(...entries: { name: string; platform: string; options?: string[] }[]): void {
  writeFileSync(
    join(project, 'export_presets.cfg'),
    entries
      .map(
        ({ name, platform, options = [] }, i) =>
          `[preset.${i}]\n\nname="${name}"\nplatform="${platform}"\nrunnable=true\n\n[preset.${i}.options]\n\n${options.join('\n')}\n`,
      )
      .join('\n'),
  );
}

function projectGodot(...lines: string[]): void {
  writeFileSync(join(project, 'project.godot'), ['config_version=5', '', ...lines, ''].join('\n'));
}

function host(): ProjectPluginHost {
  return {
    root: project,
    signal: new AbortController().signal,
    exec: (file, args, { timeoutMs }) =>
      new Promise((resolve, reject) => {
        execFile(
          file,
          [...args],
          { cwd: project, timeout: timeoutMs, env: { PATH: process.env.PATH } },
          (error, stdout, stderr) => {
            if (error && typeof error.code !== 'number') reject(error);
            else resolve({ code: error ? Number(error.code) : 0, stdout, stderr });
          },
        );
      }),
  };
}

const doctor = async () => (await createProjectPlugin(host()).doctor?.()) ?? [];
const codes = async () => (await doctor()).map((finding) => finding.code);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'stim-godot-plugin-'));
  project = join(root, 'game');
  bin = join(root, 'bin');
  mkdirSync(project);
  mkdirSync(bin);
  process.env.HOME = join(root, 'home');
  process.env.XDG_DATA_HOME = join(root, 'home', '.local', 'share');
  process.env.APPDATA = join(root, 'home', 'AppData', 'Roaming');
  process.env.PATH = bin;
  projectGodot('[rendering]', 'renderer/rendering_method.mobile="gl_compatibility"');
});

afterEach(() => {
  for (const [key, value] of Object.entries(saved))
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')('the Godot doctor', () => {
  test('an Android project reports the godot binary, then the export templates of its version, until both are there', async () => {
    presets({ name: 'Android', platform: 'Android' });
    expect(await doctor()).toEqual([expect.objectContaining({ code: 'godot-binary', title: 'Godot is not on PATH' })]);

    godotPrints('3.6.stable.official.de2f0f147');
    expect(await doctor()).toEqual([
      expect.objectContaining({ code: 'godot-binary', title: 'godot on PATH is Godot 3.6.stable, not Godot 4' }),
    ]);

    godotPrints('4.7.2.stable.official.ed1daf0bf');
    installTemplates('4.7.2.stable', ['android_debug.apk']);
    const [templates, ...rest] = await doctor();
    expect(rest).toEqual([]);
    expect(templates).toMatchObject({ code: 'godot-templates' });
    expect(templates?.detail).toBe(
      `Godot exports this project's presets from ${templatesOf('4.7.2.stable')}, which lacks android_release.apk.`,
    );

    installTemplates('4.7.2.stable', ['android_release.apk']);
    expect(await doctor()).toEqual([]);
  });

  test.each([
    { case: 'a relative PATH entry', entry: 'tools' },
    { case: 'an empty PATH entry', entry: '' },
    { case: 'a . PATH entry', entry: '.' },
  ])('a godot in the project, reached through $case, never runs', async ({ entry }) => {
    presets({ name: 'Android', platform: 'Android' });
    const ran = join(root, 'ran');
    for (const dir of [project, join(project, 'tools')]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'godot'), `#!/bin/sh\ntouch ${ran}\necho 4.7.2.stable.official.ed1daf0bf\n`);
      chmodSync(join(dir, 'godot'), 0o755);
    }
    process.env.PATH = [entry, bin].join(':');
    expect(await doctor()).toEqual([expect.objectContaining({ code: 'godot-binary', title: 'Godot is not on PATH' })]);
    expect(existsSync(ran)).toBe(false);

    godotPrints('4.7.2.stable.official.ed1daf0bf');
    installTemplates('4.7.2.stable', ['android_debug.apk', 'android_release.apk']);
    expect(await codes()).toEqual([]);
    expect(existsSync(ran)).toBe(false);
  });

  test('a PATH entry that cannot be read is skipped', async () => {
    presets({ name: 'Android', platform: 'Android' });
    godotPrints('4.7.2.stable.official.ed1daf0bf');
    installTemplates('4.7.2.stable', ['android_debug.apk', 'android_release.apk']);
    const locked = join(root, 'locked');
    mkdirSync(locked);
    writeFileSync(join(locked, 'godot'), '#!/bin/sh\nexit 1\n');
    chmodSync(locked, 0);
    process.env.PATH = [locked, bin].join(':');
    try {
      expect(await codes()).toEqual([]);
    } finally {
      chmodSync(locked, 0o755);
    }
  });

  test('a godot that runs but reports no version is named as such, not as missing from PATH', async () => {
    presets({ name: 'Android', platform: 'Android' });
    writeFileSync(join(bin, 'godot'), '#!/bin/sh\nexit 3\n');
    chmodSync(join(bin, 'godot'), 0o755);
    expect(await doctor()).toEqual([
      expect.objectContaining({
        code: 'godot-binary',
        title: 'godot --version did not report a Godot version',
        detail: expect.stringContaining('godot --version exited with 3'),
      }),
    ]);
  });

  test.each([
    { build: 'a .mono build', version: '4.4.1.stable.mono.official.49a5bc7b6', folder: '4.4.1.stable.mono' },
    {
      build: 'a double-precision build',
      version: '4.7.2.stable.double.custom_build.ed1daf0bf',
      folder: '4.7.2.stable.double',
    },
  ])('the templates folder is named by the version without its build name, for $build', async ({ version, folder }) => {
    presets({ name: 'Android', platform: 'Android' });
    godotPrints(version);
    installTemplates(folder, ['android_debug.apk', 'android_release.apk']);
    expect(await codes()).toEqual([]);
  });

  test.each([
    {
      case: 'custom templates for both modes that exist',
      options: (t: string) => [`custom_template/debug="${t}"`, `custom_template/release="${t}"`],
      lacks: [],
    },
    {
      case: 'a custom release template only, which leaves debug to the installed template',
      options: (t: string) => [`custom_template/debug=""`, `custom_template/release="${t}"`],
      lacks: ['which lacks android_debug.apk.'],
    },
    {
      case: 'a custom template that is not on this machine',
      options: (t: string) => [`custom_template/debug="${t}.gone"`, `custom_template/release="${t}"`],
      lacks: ['t.apk.gone'],
    },
    { case: 'a Gradle build', options: () => ['gradle_build/use_gradle_build=true'], lacks: [] },
    {
      case: 'the installed templates',
      options: () => ['custom_template/debug=""'],
      lacks: ['which lacks android_debug.apk, android_release.apk.'],
    },
  ])('an Android preset exported with $case', async ({ options, lacks }) => {
    const custom = join(root, 't.apk');
    writeFileSync(custom, '');
    presets({ name: 'Android', platform: 'Android', options: options(custom) });
    godotPrints('4.7.2.stable.official.ed1daf0bf');
    expect(await doctor()).toEqual(
      lacks.map((part) => expect.objectContaining({ code: 'godot-templates', detail: expect.stringContaining(part) })),
    );
  });

  test('a project with no Android or macOS preset, or one under another name, reports the preset', async () => {
    godotPrints('4.7.2.stable.official.ed1daf0bf');
    installTemplates('4.7.2.stable', ['android_debug.apk', 'android_release.apk']);
    expect(await codes()).toEqual(['godot-preset']);

    presets({ name: 'Web', platform: 'Web' });
    expect(await codes()).toEqual(['godot-preset']);

    presets({ name: 'Android Debug', platform: 'Android' });
    expect(await doctor()).toEqual([
      expect.objectContaining({ code: 'godot-preset', title: 'No Android export preset is named Android' }),
    ]);

    presets({ name: 'Android Debug', platform: 'Android' }, { name: 'Android', platform: 'Android' });
    expect(await codes()).toEqual([]);
  });

  test.skipIf(process.platform !== 'darwin')(
    'macOS presets get the macOS template check, and an Android-only project none',
    async () => {
      godotPrints('4.7.2.stable.official.ed1daf0bf');
      installTemplates('4.7.2.stable', ['android_debug.apk', 'android_release.apk']);
      presets({ name: 'Android', platform: 'Android' });
      expect(await codes()).toEqual([]);

      presets({ name: 'mac', platform: 'macOS' });
      expect((await doctor()).map(({ code, title }) => [code, title])).toEqual([
        ['godot-preset', 'No macOS export preset is named macOS'],
        ['godot-templates', 'The Godot 4.7.2.stable export templates are not installed'],
      ]);
    },
  );

  test.each([
    { case: 'the Mobile renderer by default on 4.7', version: '4.7.2', lines: [], found: true },
    {
      case: 'the setting turned off',
      version: '4.7.2',
      lines: ['[display]', 'window/frame_pacing/android/enable_frame_pacing=false'],
      found: false,
    },
    {
      case: 'the Compatibility renderer',
      version: '4.7.2',
      lines: ['[rendering]', 'renderer/rendering_method.mobile="gl_compatibility"'],
      found: false,
    },
    {
      case: 'an Android override of the Compatibility renderer',
      version: '4.7.2',
      lines: ['[rendering]', 'renderer/rendering_method.android="gl_compatibility"'],
      found: false,
    },
    {
      case: 'an Android override of Forward+ over a Compatibility mobile renderer',
      version: '4.7.2',
      lines: [
        '[rendering]',
        'renderer/rendering_method.mobile="gl_compatibility"',
        'renderer/rendering_method.android="forward_plus"',
      ],
      found: true,
    },
    { case: 'Godot 4.8, which fixed it', version: '4.8', lines: [], found: false },
    { case: 'Godot 4.4, the first with frame pacing', version: '4.4', lines: [], found: true },
    { case: 'Godot 4.3, which has no frame pacing', version: '4.3', lines: [], found: false },
  ])('the emulator black screen is reported for $case: $found', async ({ version, lines, found }) => {
    presets({ name: 'Android', platform: 'Android' });
    godotPrints(`${version}.stable.official.abc1234`);
    installTemplates(`${version}.stable`, ['android_debug.apk', 'android_release.apk']);
    projectGodot(...lines);
    expect(await codes()).toEqual(found ? ['godot-frame-pacing'] : []);
  });
});
