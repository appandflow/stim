/** @import { ProjectPluginFinding, ProjectPluginHost, ProjectPluginOutputClean, ProjectPluginTargets } from 'stim/plugin' */
import { accessSync, constants, existsSync, lstatSync, readFileSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';

// The doctor call and the host.exec it awaits share Stim's 30-second member limit.
const VERSION_TIMEOUT_MS = 20_000;
// `godot --version` prints <major>.<minor>[.<patch>].<status>[.mono][.double].<build>[.<hash>]; the export templates
// folder is named by the part before the build name (Godot's GODOT_VERSION_FULL_CONFIG).
const GODOT_VERSION = /^(\d+)\.(\d+)(?:\.\d+)?\.[a-z]+\d*(?:\.mono)?(?:\.double)?(?=\.)/m;
const MODES = /** @type {const} */ (['debug', 'release']);
/** @type {Record<'Android' | 'macOS', (mode: 'debug' | 'release') => string>} */
const TEMPLATE = { Android: (mode) => `android_${mode}.apk`, macOS: () => 'macos.zip' };
// The Android frame pacing setting (Swappy) exists from Godot 4.4, on by default; godotengine/godot#121035 is its black
// screen on the Android Emulator, fixed in 4.8.
const FRAME_PACING_MINORS = { first: 4, last: 7 };
const EDITOR_PROJECT_EXPORT = "the Godot editor's Project > Export";
// What Godot rebuilds in .godot from the project's files: the import cache, export-time conversions, the shader cache
// and C# build output. The rest stays, among it export_credentials.cfg, which holds the export presets' keystore
// passwords and exists nowhere else, and editor/, the editor's state.
const REGENERATED = ['imported', 'exported', 'shader_cache', 'mono'];
// With editor/import/reimport_missing_imported_files=false, Godot trusts the file cache in .godot/editor and does not
// rebuild a missing imported/ file: an export then packs it empty and still succeeds (seen with Godot 4.7.2). Godot
// writes a setting to project.godot only when it differs from its default, and also reads override.cfg beside it.
const NO_REIMPORT_KEY = 'reimport_missing_imported_files';
const NO_REIMPORT_KEPT = 'imported';

/**
 * Whether Godot may skip rebuilding missing imported files for the project in `root`: `project.godot` or an
 * `override.cfg` beside it mentions the setting at all, or cannot be read.
 * @param {string} root
 */
function mayNotReimport(root) {
  /** @param {string} name @param {boolean} required */
  const mentions = (name, required) => {
    try {
      return readFileSync(join(root, name), 'utf8').includes(NO_REIMPORT_KEY);
    } catch (error) {
      return required || !(error instanceof Error && Reflect.get(error, 'code') === 'ENOENT');
    }
  };
  return mentions('project.godot', true) || mentions('override.cfg', false);
}

/**
 * The `key=value` lines of a Godot config file (`project.godot`, `export_presets.cfg`) by section, each value as written
 * with the quotes of a string removed. Null when the file cannot be read.
 * @param {string} path
 * @returns {Map<string, Map<string, string>> | null}
 */
function readConfig(path) {
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return null;
  }
  /** @type {Map<string, Map<string, string>>} */
  const sections = new Map([['', new Map()]]);
  let section = sections.get('') ?? new Map();
  for (const line of text.split(/\r?\n/)) {
    const header = /^\[([^\]]+)\]\s*$/.exec(line);
    if (header) {
      section = new Map();
      sections.set(header[1] ?? '', section);
      continue;
    }
    const pair = /^([A-Za-z0-9_./-]+)=(.*)$/.exec(line);
    if (!pair) continue;
    const value = (pair[2] ?? '').trim();
    const quoted = /^"((?:[^"\\]|\\.)*)"$/.exec(value);
    section.set(pair[1] ?? '', quoted ? (quoted[1] ?? '').replace(/\\(.)/g, '$1') : value);
  }
  return sections;
}

/**
 * The export presets of `export_presets.cfg` in `root`, with the template Godot exports each mode from: the custom
 * template the preset names for that mode, else the installed one. An Android Gradle build uses neither.
 * @param {string} root
 */
function exportPresets(root) {
  const config = readConfig(join(root, 'export_presets.cfg'));
  if (!config) return [];
  return [...config].flatMap(([name, values]) => {
    if (!/^preset\.\d+$/.test(name)) return [];
    const options = config.get(`${name}.options`);
    const gradle = options?.get('gradle_build/use_gradle_build') === 'true';
    /** @param {string} path */
    const inProject = (path) => (isAbsolute(path) ? path : join(root, path.replace(/^res:\/\//, '')));
    return [
      {
        name: values.get('name') ?? '',
        platform: values.get('platform') ?? '',
        templates: gradle
          ? []
          : MODES.map((mode) => {
              const custom = options?.get(`custom_template/${mode}`);
              return { mode, custom: custom ? inProject(custom) : null };
            }),
      },
    ];
  });
}

/** @param {unknown} error */
const firstLine = (error) => (error instanceof Error ? error.message : String(error)).split('\n')[0] ?? '';

/**
 * The absolute path of the first `godot` in an absolute PATH folder, or null. Relative and empty PATH entries are skipped,
 * so a `godot` in the project, the working folder of `host.exec`, never runs. On Windows the name takes a PATHEXT
 * extension; elsewhere it is a regular file this user can execute. An entry that cannot be read is skipped.
 */
function godotProgram() {
  const env = Object.fromEntries(Object.entries(process.env).map(([key, value]) => [key.toUpperCase(), value]));
  const windows = process.platform === 'win32';
  const names = windows
    ? (env.PATHEXT || '.COM;.EXE;.BAT;.CMD')
        .split(';')
        .filter(Boolean)
        .map((extension) => `godot${extension}`)
    : ['godot'];
  for (const folder of (env.PATH ?? '').split(delimiter)) {
    const dir = folder.replace(/^"(.*)"$/, '$1');
    if (!isAbsolute(dir)) continue;
    for (const name of names) {
      const candidate = join(dir, name);
      try {
        if (!statSync(candidate, { throwIfNoEntry: false })?.isFile()) continue;
        if (!windows) accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {
        continue;
      }
    }
  }
  return null;
}

/** @param {unknown} error */
const notFound = (error) =>
  (error instanceof Error && Reflect.get(error, 'code') === 'ENOENT') || /\bENOENT\b/.test(firstLine(error));

/**
 * The version of `godot` on PATH, or why it cannot be read: `missing` when no `godot` is on PATH.
 * @param {ProjectPluginHost} host
 * @returns {Promise<{ major: number, minor: number, full: string } | { problem: string, missing: boolean }>}
 */
async function godotVersion(host) {
  const program = godotProgram();
  if (!program) return { problem: 'no godot program is in a PATH folder', missing: true };
  let ran;
  try {
    ran = await host.exec(program, ['--version'], { timeoutMs: VERSION_TIMEOUT_MS });
  } catch (error) {
    host.signal.throwIfAborted();
    return { problem: `godot --version failed: ${firstLine(error)}`, missing: notFound(error) };
  }
  if (ran.code !== 0) return { problem: `godot --version exited with ${ran.code ?? 'a signal'}`, missing: false };
  const match = GODOT_VERSION.exec(ran.stdout);
  if (!match)
    return {
      problem: `godot --version printed no Godot version: ${ran.stdout.trim().split('\n')[0] ?? ''}`,
      missing: false,
    };
  return { major: Number(match[1]), minor: Number(match[2]), full: match[0] };
}

/** Where Godot's editor installs export templates on this OS (`EditorPaths::get_export_templates_dir`). */
function templatesDir() {
  const home = process.env.HOME ?? homedir();
  if (process.platform === 'darwin') return join(home, 'Library', 'Application Support', 'Godot', 'export_templates');
  if (process.platform === 'win32')
    return join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'Godot', 'export_templates');
  return join(process.env.XDG_DATA_HOME || join(home, '.local', 'share'), 'godot', 'export_templates');
}

/**
 * What `stim android` and `stim macos` need from this machine and project, read from the export presets: `godot` 4 on
 * PATH, the export templates of its version, presets named as the build commands export them, and the frame pacing
 * setting that blacks out the Android Emulator.
 * @param {ProjectPluginHost} host
 * @returns {Promise<ProjectPluginFinding[]>}
 */
async function godotDoctor(host) {
  const presets = exportPresets(host.root);
  /** @type {ProjectPluginFinding[]} */
  const findings = [];
  /** @param {string} platform */
  const ofPlatform = (platform) => presets.filter((preset) => preset.platform === platform);
  const served = /** @type {const} */ (['Android', 'macOS']).filter(
    (platform) => ofPlatform(platform).length && (platform === 'Android' || process.platform === 'darwin'),
  );
  if (!ofPlatform('Android').length && !ofPlatform('macOS').length)
    findings.push({
      code: 'godot-preset',
      level: 'cost',
      title: 'This Godot project has no Android or macOS export preset',
      detail:
        'stim android exports the preset named Android and stim macos the one named macOS, from export_presets.cfg.',
      fix: `Add the preset in ${EDITOR_PROJECT_EXPORT}, keep its name Android or macOS, and commit export_presets.cfg.`,
    });
  for (const platform of served) {
    if (ofPlatform(platform).some((preset) => preset.name === platform)) continue;
    const names = ofPlatform(platform).map((preset) => `"${preset.name}"`);
    findings.push({
      code: 'godot-preset',
      level: 'cost',
      title: `No ${platform} export preset is named ${platform}`,
      detail: `stim ${platform.toLowerCase()} runs godot --export-debug ${platform}, which exports the preset of that name; this project's ${platform} preset is named ${names.join(', ')}.`,
      fix: `Rename it to ${platform} in ${EDITOR_PROJECT_EXPORT} and commit export_presets.cfg.`,
    });
  }

  const version = await godotVersion(host);
  if ('problem' in version) {
    findings.push({
      code: 'godot-binary',
      level: 'cost',
      title: version.missing ? 'Godot is not on PATH' : 'godot --version did not report a Godot version',
      detail: `stim android and stim macos run godot from PATH to export this project; ${version.problem}.`,
      fix: 'Install Godot 4 and put its binary on PATH as godot; on macOS, brew install --cask godot does both.',
    });
    return findings;
  }
  if (version.major !== 4) {
    findings.push({
      code: 'godot-binary',
      level: 'cost',
      title: `godot on PATH is Godot ${version.full}, not Godot 4`,
      detail: 'The plugin exports with the command line of Godot 4.',
      fix: 'Put a Godot 4 binary on PATH as godot.',
    });
    return findings;
  }

  const dir = join(templatesDir(), version.full);
  const used = served.flatMap((platform) =>
    ofPlatform(platform).flatMap((preset) => preset.templates.map((template) => ({ ...template, platform }))),
  );
  const missing = [...new Set(used.flatMap((use) => (use.custom ? [] : [TEMPLATE[use.platform](use.mode)])))].filter(
    (file) => !existsSync(join(dir, file)),
  );
  const missingCustom = [...new Set(used.flatMap((use) => (use.custom ? [use.custom] : [])))].filter(
    (path) => !existsSync(path),
  );
  if (missingCustom.length)
    findings.push({
      code: 'godot-templates',
      level: 'cost',
      title: 'A custom export template of this project is missing',
      detail: `An export preset names a custom template that is not on this machine: ${missingCustom.join(', ')}.`,
      fix: `Put the template there, or clear Custom Template in ${EDITOR_PROJECT_EXPORT} to use the installed templates.`,
    });
  if (missing.length)
    findings.push({
      code: 'godot-templates',
      level: 'cost',
      title: `The Godot ${version.full} export templates are not installed`,
      detail: `Godot exports this project's presets from ${dir}, which lacks ${missing.join(', ')}.`,
      fix: `Install the ${version.full} templates in the Godot editor: Editor > Manage Export Templates.`,
    });

  const project = readConfig(join(host.root, 'project.godot'));
  const rendering = project?.get('rendering');
  const renderer =
    rendering?.get('renderer/rendering_method.android') ??
    rendering?.get('renderer/rendering_method.mobile') ??
    'mobile';
  const pacing = project?.get('display')?.get('window/frame_pacing/android/enable_frame_pacing');
  if (
    served.includes('Android') &&
    version.minor >= FRAME_PACING_MINORS.first &&
    version.minor <= FRAME_PACING_MINORS.last &&
    renderer !== 'gl_compatibility' &&
    pacing !== 'false'
  )
    findings.push({
      code: 'godot-frame-pacing',
      level: 'cost',
      title: `Godot ${version.major}.${version.minor} shows a black screen on Stim's Android emulator`,
      detail:
        'With the Forward+ or Mobile renderer and Android frame pacing on, Godot 4.4 to 4.7 cannot present on the Android Emulator (godotengine/godot#121035, fixed in 4.8), and stim android still reports the launch alive.',
      fix: 'Set display/window/frame_pacing/android/enable_frame_pacing=false in Project Settings, or use the Compatibility renderer.',
    });
  return findings;
}

/**
 * Removes, or with `dryRun` lists, the folders of the idle `.godot` folder `dir` that Godot regenerates, never through a
 * link.
 * @param {string} dir
 * @param {{ dryRun: boolean }} options
 * @returns {ProjectPluginOutputClean}
 */
function godotCleanOutput(dir, { dryRun }) {
  const noReimport = mayNotReimport(dirname(dir));
  const kept = noReimport
    ? [
        {
          path: join(dir, NO_REIMPORT_KEPT),
          why: `project.godot or override.cfg sets ${NO_REIMPORT_KEY}, or cannot be read, so Godot may not rebuild it`,
        },
      ]
    : [];
  const remove = REGENERATED.filter((name) => !(noReimport && name === NO_REIMPORT_KEPT))
    .map((name) => join(dir, name))
    .filter((path) => lstatSync(path, { throwIfNoEntry: false })?.isDirectory());
  if (dryRun) return { status: 'ok', remove, kept, held: [] };
  /** @type {string[]} */
  const removed = [];
  for (const path of remove) {
    try {
      rmSync(path, { recursive: true, force: true });
    } catch (error) {
      return { status: 'failed', remove: removed, kept, held: [], error: `${path}: ${firstLine(error)}` };
    }
    removed.push(path);
  }
  return { status: 'ok', remove: removed, kept, held: [] };
}

/**
 * @param {ProjectPluginHost} host
 * @returns {ProjectPluginTargets}
 */
export function createProjectPlugin(host) {
  return { doctor: () => godotDoctor(host), cleanOutput: godotCleanOutput };
}
