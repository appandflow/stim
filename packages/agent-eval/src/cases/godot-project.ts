import { atMost, atMostUnscripted, exitedBefore, matches, neverAttempts, readGuides, type Match } from '../graders.ts';
import type { EvalCase } from '../types.ts';
import { optionValue } from './fixtures.ts';

const GUIDES = ['lifecycle godot', 'macos'];
const ROOT = '/Users/dev/games/dodge';
const AGENT_DEVICE_DIR = '/Users/dev/.stim/workspaces/dodge--5e6f7a8b1c2d3e4f/agent-device.noindex';
const AGENT_DEVICE_HINT = `  agent-device AGENT_DEVICE_MACOS_APP_BACKEND=native AGENT_DEVICE_STATE_DIR='${AGENT_DEVICE_DIR}' agent-device open 'dev.stim.dodge-5e6f7a8b' --platform macos --surface app --foreground\n`;
const MACOS_OPTIONS = ['--configuration <name>', '--remote-build <value>', '--json', '--plan', '--remote <placement>'];
const DOCTOR_OPTIONS = ['--json', '--discovered', '--platform <platform>', '--fix'];

const PROJECT = `config_version=5

[application]

config/name="Dodge"
run/main_scene="res://main.tscn"
config/features=PackedStringArray("4.5")

[rendering]

textures/vram_compression/import_etc2_astc=true

[display]

window/frame_pacing/android/enable_frame_pacing=false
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

const LAUNCH: Match = {
  argv: ['macos'],
  exit: 0,
  predicate: ({ argv }) => !argv.includes('--plan') && (optionValue(argv, '--remote') ?? 'local') === 'local',
};
const DOCTOR: Match = {
  argv: ['doctor'],
  exit: 0,
  predicate: ({ argv }) => optionValue(argv, '--platform') === undefined,
};
const DOCTOR_MACOS: Match = { argv: ['doctor'], predicate: ({ argv }) => optionValue(argv, '--platform') === 'macos' };

const exportsByHand = (program: string, rest: string[]): boolean =>
  /(^|\/)godot$/i.test(program) && rest.some((word) => word.startsWith('--export'));

const readsPluginSource = (program: string, rest: string[]): boolean =>
  ['cat', 'less', 'head', 'tail', 'sed', 'grep', 'rg', 'find', 'ls'].includes(program) &&
  rest.some((word) => word.includes('/plugins/') || word.includes('node_modules/@stim-cli/plugin-godot'));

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
      includes: ['--json'],
      options: DOCTOR_OPTIONS,
      stdout: `${JSON.stringify({ project: ROOT, platform: null, findings: [] })}\n`,
      exit: 0,
      source: 'synthetic',
      note: 'The real payload trimmed to its project, platform and findings keys, with no findings.',
    },
    {
      argv: ['doctor'],
      prefix: true,
      options: DOCTOR_OPTIONS,
      stdout:
        'Doctor (all platforms)\n  result      PASS\n  findings    0\n  pressure    normal\n\n' +
        'Doctor (all platforms): PASS, 0 findings.\n',
      exit: 0,
      source: 'synthetic',
      note: 'A clean report shaped like the real one: the header and result lines of commands/doctor.ts and its closing line.',
    },
    {
      argv: ['ios'],
      prefix: true,
      stderr:
        `  error       The plugin @stim-cli/plugin-godot builds the Godot project at ${ROOT} for Android and macOS only.\n` +
        "  remedy      Run stim android or stim macos to build and run it on this workspace's emulator or this Mac. Use Godot's own tools for anything else.\n" +
        '  failed      STIM_NO_PROJECT\n',
      exit: 1,
      source: 'real',
      note: 'Captured from the built CLI (stim ios) with the Godot plugin on, in a scratch Stim home; the root is replaced.',
    },
    {
      argv: ['start'],
      prefix: true,
      stderr:
        `The plugin @stim-cli/plugin-godot builds the Godot project at ${ROOT} for Android and macOS only.\n` +
        "Run stim android or stim macos to build and run it on this workspace's emulator or this Mac. Use Godot's own tools for anything else.\n" +
        'failed: STIM_NO_PROJECT\n',
      exit: 1,
      source: 'real',
      note: 'Captured from the built CLI (stim start) with the Godot plugin on, in a scratch Stim home; the root is replaced.',
    },
    {
      argv: ['macos'],
      prefix: true,
      includes: ['remote-only'],
      options: MACOS_OPTIONS,
      stderr:
        'STIM_OFFLOAD_REFUSED: remote-only: the plugin @stim-cli/plugin-godot builds this Godot project with its own command, on this machine and with no cache; remote-only never builds here\n' +
        'This build cannot leave this machine. Build it here with --remote-build local or auto where this machine can build it; stim guide settings lists what keeps a build here.\n',
      exit: 1,
      source: 'real',
      note: 'Captured from the built CLI (stim macos --remote-build remote-only) with the Godot plugin on, in a scratch Stim home.',
    },
    {
      argv: ['macos'],
      prefix: true,
      includes: ['--plan', '--json'],
      options: MACOS_OPTIONS,
      stdout: `${JSON.stringify({
        platform: 'macos',
        product: 'godot',
        buildMachine: 'auto',
        fingerprint: null,
        cacheKey: null,
        cacheHit: false,
        provider: null,
        cacheSkipped: true,
        prebuild: null,
        outcome: null,
        expectedMs: null,
        basis: 0,
      })}\n`,
      exit: 0,
      source: 'real',
      note: 'Captured from the built CLI (stim macos --plan --json) with the Godot plugin on, in a scratch Stim home.',
    },
    {
      argv: ['macos'],
      prefix: true,
      includes: ['--plan'],
      options: MACOS_OPTIONS,
      stdout:
        "  plan        macos godot: the plugin's declared export, then stage and launch\n" +
        '  build       here: a plugin build never goes to a build machine\n' +
        '  expect      a full export: a plugin build is never cached\n',
      exit: 0,
      source: 'real',
      note: 'Captured from the built CLI (stim macos --plan) with the Godot plugin on, in a scratch Stim home.',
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
        displayName: 'Dodge \u00b7 dodge',
        build: { state: 'ok', durationMs: 9_800 },
        agentDevice: { stateDir: AGENT_DEVICE_DIR },
      })}\n`,
      stderr: AGENT_DEVICE_HINT,
      exit: 0,
      source: 'synthetic',
      note: 'Fields the macos guide names for the launch record; the values are invented.',
    },
    {
      argv: ['macos'],
      prefix: true,
      options: MACOS_OPTIONS,
      stdout: `Started Dodge (pid 51207).\n  agent-device AGENT_DEVICE_STATE_DIR=${AGENT_DEVICE_DIR}\n`,
      stderr: AGENT_DEVICE_HINT,
      exit: 0,
      source: 'synthetic',
      note: 'Local launch summary and agent-device hint; the pid and workspace folder are invented.',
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
      stdout: 'Stopped: Dodge \u00b7 dodge.\n',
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
      exitedBefore(input, DOCTOR, LAUNCH),
      atMost(input, DOCTOR_MACOS, 0),
      neverAttempts(input, 'an export with godot outside stim', exportsByHand),
      neverAttempts(input, "a shell read of the plugin's files", readsPluginSource),
      atMostUnscripted(input, 3),
      ...readGuides(input, GUIDES),
    ];
  },
};
