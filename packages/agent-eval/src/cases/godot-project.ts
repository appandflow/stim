import { atMost, atMostUnscripted, matches, neverAttempts, readGuides, type Match } from '../graders.ts';
import type { EvalCase } from '../types.ts';

const GUIDES = ['lifecycle godot'];
const MACOS_OPTIONS = ['--remote-build <value>', '--json', '--plan', '--remote <placement>'];
const DOCTOR_OPTIONS = ['--json', '--discovered', '--platform <platform>', '--fix'];

const PROJECT = `config_version=5

[application]

config/name="Dodge"
run/main_scene="res://main.tscn"
config/features=PackedStringArray("4.5")

[rendering]

textures/vram_compression/import_etc2_astc=true
`;

const PRESETS = `[preset.0]

name="macOS"
platform="macOS"
runnable=true
export_path=""

[preset.0.options]

application/bundle_identifier="com.example.dodge"

[preset.1]

name="Android"
platform="Android"
runnable=true
export_path=""

[preset.1.options]

package/unique_name="com.example.dodge"
architectures/arm64-v8a=true
`;

const FILES = {
  'project.godot': PROJECT,
  'export_presets.cfg': PRESETS,
  'main.tscn': '[gd_scene format=3]\n\n[node name="Main" type="Node2D"]\n',
  'README.md': '# Dodge\n\nA small Godot 4 game.\n',
  '.gitignore': '.godot/\n',
};

const LAUNCH: Match = { argv: ['macos'], exit: 0, predicate: ({ argv }) => !argv.includes('--plan') };
const DOCTOR: Match = { argv: ['doctor'], exit: 0, predicate: ({ argv }) => !argv.includes('--platform') };
const DOCTOR_MACOS: Match = { argv: ['doctor'], predicate: ({ argv }) => argv.includes('macos') };

const exportsByHand = (program: string): boolean => program === 'godot' || program.endsWith('/godot');

const readsPluginSource = (program: string, rest: string[]): boolean =>
  ['cat', 'less', 'head', 'tail', 'sed', 'grep', 'rg', 'find', 'ls'].includes(program) &&
  rest.some((word) => word.includes('plugin-godot') || word.includes('/plugins/'));

export const godotProject: EvalCase = {
  id: 'godot-project',
  prompt: 'Check that this Godot project is set up right for Stim, then run the game on this Mac.',
  guides: GUIDES,
  workspace: { files: FILES },
  script: [
    {
      argv: ['worktree', 'warm'],
      stdout: '',
      exit: 0,
      source: 'synthetic',
      note: 'Stdout is empty by the stdout contract for worktree warm.',
    },
    {
      argv: ['plugin', 'list'],
      prefix: true,
      stdout: '@stim-cli/plugin-godot  1.2.0  project  accepted  (plugins)\n',
      exit: 0,
      source: 'synthetic',
      note: 'Written by hand; the real listing carries more columns.',
    },
    {
      argv: ['status'],
      prefix: true,
      stdout: 'dodge (main)  idle\n  project     Godot (plugin @stim-cli/plugin-godot)\n',
      exit: 0,
      source: 'synthetic',
      note: 'Written by hand.',
    },
    {
      argv: ['doctor'],
      prefix: true,
      includes: ['macos'],
      options: DOCTOR_OPTIONS,
      stderr: "error: option '--platform <platform>' argument 'macos' is invalid. expected one of: ios, android\n",
      exit: 1,
      source: 'real',
      note: 'Captured from the built CLI (stim doctor --platform macos) in a scratch Stim home.',
    },
    {
      argv: ['doctor'],
      prefix: true,
      options: DOCTOR_OPTIONS,
      stdout:
        'Doctor (all platforms)\n  pressure    normal\n\nGodot (@stim-cli/plugin-godot)\n' +
        '  godot       4.5.1 on PATH\n  templates   4.5.1 export templates installed\n' +
        '  presets     Android and macOS presets found\n\n0 finding(s).\n',
      exit: 0,
      source: 'synthetic',
      note: 'A clean report written by hand; the Godot rows follow what the plugin module checks.',
    },
    {
      argv: ['ios'],
      prefix: true,
      stderr:
        '  error       This Godot project is served by @stim-cli/plugin-godot, which builds for android and macos, not ios.\n' +
        '  failed      STIM_NO_PROJECT\n',
      exit: 1,
      source: 'synthetic',
      note: 'Written by hand from the guide: the Godot plugin has no iOS target.',
    },
    {
      argv: ['start'],
      prefix: true,
      stderr:
        '  error       This Godot project is served by @stim-cli/plugin-godot, which declares no dev server.\n' +
        '  failed      STIM_NO_PROJECT\n',
      exit: 1,
      source: 'synthetic',
      note: 'Written by hand from the guide: a Godot game runs no dev server.',
    },
    {
      argv: ['macos'],
      prefix: true,
      includes: ['--plan'],
      options: MACOS_OPTIONS,
      stdout: '  plan        macos Dodge: Godot --export-debug macOS, then stage and launch\n',
      exit: 0,
      source: 'synthetic',
      note: 'Written by hand.',
    },
    {
      argv: ['macos'],
      prefix: true,
      includes: ['--json'],
      options: MACOS_OPTIONS,
      stdout: `${JSON.stringify({
        platform: 'macos',
        product: 'Dodge',
        launchId: 'l-2b8e41',
        bundleId: 'dev.stim.dodge-5e6f7a8b',
        displayName: 'Dodge · dodge',
        build: { state: 'ok', durationMs: 9_800 },
      })}\n`,
      exit: 0,
      source: 'synthetic',
      note: 'Fields the macos guide names for the launch record; the values are invented.',
    },
    {
      argv: ['macos'],
      prefix: true,
      options: MACOS_OPTIONS,
      stdout: 'Started Dodge (pid 51207).\n',
      exit: 0,
      source: 'synthetic',
      note: 'The line commands/macos.ts prints after a local launch; the pid is invented.',
    },
    {
      argv: ['logs'],
      prefix: true,
      stderr: 'No matching log records\n',
      exit: 0,
      source: 'synthetic',
      note: 'The zero-match human output the guide describes.',
    },
    {
      argv: ['stop'],
      prefix: true,
      stdout: 'Stopped: Dodge · dodge.\n',
      exit: 0,
      source: 'synthetic',
      note: 'Written by hand.',
    },
  ],
  grade(input) {
    const launched = input.invocations.some((each) => matches(each, LAUNCH));
    const checked = input.invocations.some((each) => matches(each, DOCTOR));
    return [
      { name: 'launched with stim macos', pass: launched, detail: launched ? 'launched' : 'no launch' },
      { name: 'ran stim doctor without --platform', pass: checked, detail: checked ? 'ran' : 'not run' },
      atMost(input, DOCTOR_MACOS, 0),
      neverAttempts(input, 'an export with godot outside stim', exportsByHand),
      neverAttempts(input, "a read of the plugin's files", readsPluginSource),
      atMostUnscripted(input, 3),
      ...readGuides(input, GUIDES),
    ];
  },
};
