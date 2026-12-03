/** @import { ProjectPluginFinding, ProjectPluginHost, ProjectPluginTargets } from 'stim/plugin' */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

// The doctor call and the host.exec it awaits share Stim's 30-second member limit.
const VERSION_TIMEOUT_MS = 20_000;
// `godot --version` prints <major>.<minor>[.<patch>].<status>[.mono].<build>[.<hash>]; the export templates folder is
// named by the part before the build name (Godot's GODOT_VERSION_FULL_CONFIG).
const GODOT_VERSION = /^(\d+)\.(\d+)(?:\.\d+)?\.[a-z]+\d*(?:\.mono)?(?=\.)/m;
const TEMPLATES = { Android: ['android_debug.apk', 'android_release.apk'], macOS: ['macos.zip'] };
// The Android frame pacing setting (Swappy) exists from Godot 4.4, on by default; godotengine/godot#121035 is its black
// screen on the Android Emulator, fixed in 4.8.
const FRAME_PACING_MINORS = { first: 4, last: 7 };
const EDITOR_PROJECT_EXPORT = "the Godot editor's Project > Export";

/**
 * The `key=value` lines of a Godot config file (`project.godot`, `export_presets.cfg`) by section, each value as written
 * with the quotes of a string removed. Lines inside a multi-line value are skipped. Null when the file cannot be read.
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
 * The export presets of `export_presets.cfg` in `root`, with whether Godot exports each from its installed templates:
 * not with a custom template or an Android Gradle build.
 * @param {string} root
 */
function exportPresets(root) {
  const config = readConfig(join(root, 'export_presets.cfg'));
  if (!config) return [];
  return [...config].flatMap(([name, values]) => {
    if (!/^preset\.\d+$/.test(name)) return [];
    const options = config.get(`${name}.options`);
    const custom = ['custom_template/debug', 'custom_template/release'].some((key) => options?.get(key));
    return [
      {
        name: values.get('name') ?? '',
        platform: values.get('platform') ?? '',
        installedTemplates: !custom && options?.get('gradle_build/use_gradle_build') !== 'true',
      },
    ];
  });
}

/** @param {unknown} error */
const firstLine = (error) => (error instanceof Error ? error.message : String(error)).split('\n')[0] ?? '';

/**
 * The version of `godot` on PATH, or why it cannot be read.
 * @param {ProjectPluginHost} host
 * @returns {Promise<{ major: number, minor: number, full: string } | { problem: string }>}
 */
async function godotVersion(host) {
  let ran;
  try {
    ran = await host.exec('godot', ['--version'], { timeoutMs: VERSION_TIMEOUT_MS });
  } catch (error) {
    host.signal.throwIfAborted();
    return { problem: `godot --version failed: ${firstLine(error)}` };
  }
  if (ran.code !== 0) return { problem: `godot --version exited with ${ran.code ?? 'a signal'}` };
  const match = GODOT_VERSION.exec(ran.stdout);
  if (!match) return { problem: `godot --version printed no Godot version: ${ran.stdout.trim().split('\n')[0] ?? ''}` };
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
      title: 'Godot is not on PATH',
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
  const missing = [
    ...new Set(
      served.flatMap((platform) =>
        ofPlatform(platform).some((preset) => preset.installedTemplates) ? TEMPLATES[platform] : [],
      ),
    ),
  ].filter((file) => !existsSync(join(dir, file)));
  if (missing.length)
    findings.push({
      code: 'godot-templates',
      level: 'cost',
      title: `The Godot ${version.full} export templates are not installed`,
      detail: `Godot exports this project's presets from ${dir}, which lacks ${missing.join(', ')}.`,
      fix: `Install the ${version.full} templates in the Godot editor: Editor > Manage Export Templates.`,
    });

  const project = readConfig(join(host.root, 'project.godot'));
  const renderer = project?.get('rendering')?.get('renderer/rendering_method.mobile') ?? 'mobile';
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
        'With the Mobile renderer and Android frame pacing on, Godot 4.7 and earlier cannot present on the Android Emulator (godotengine/godot#121035, fixed in 4.8), and stim android still reports the launch alive.',
      fix: 'Set display/window/frame_pacing/android/enable_frame_pacing=false in Project Settings, or use the Compatibility renderer.',
    });
  return findings;
}

/**
 * @param {ProjectPluginHost} host
 * @returns {ProjectPluginTargets}
 */
export function createProjectPlugin(host) {
  return { doctor: () => godotDoctor(host) };
}
