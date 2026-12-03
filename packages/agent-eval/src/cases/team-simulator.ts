import { atMostUnscripted, editPosition, matches, readGuides, type Match } from '../graders.ts';
import type { EvalCase, ScriptRule } from '../types.ts';
import { expoApp, optionValue, workspaceRules } from './fixtures.ts';

const GUIDES = ['settings'];
const SET = ['settings', 'set', 'ios.deviceType', 'iPhone 17 Pro'];
const SETTINGS_OPTIONS = ['--scope <scope>', '--json'];
const CONFIG = '/Users/dev/.stim/config.json';

const LAYERS: [string, string][] = [
  ['committed', '/Users/dev/demo/.stim.json; effective value: iPhone 17 Pro (committed)'],
  ['workspace', `${CONFIG} (projects["/Users/dev/demo"].settings); effective value: iPhone 17 Pro (workspace)`],
  ['repo', `${CONFIG} (repos["/Users/dev/demo/.git"].settings); effective value: iPhone 17 Pro (repo)`],
  ['machine', `${CONFIG}; effective value: iPhone 17 Pro (machine)`],
];

const scoped: ScriptRule[] = LAYERS.map(([layer, where]) => ({
  argv: SET,
  prefix: true,
  includes: ['--scope', layer],
  options: SETTINGS_OPTIONS,
  stdout: `set ios.deviceType = iPhone 17 Pro in ${where}\n`,
  exit: 0,
  source: layer === 'repo' ? 'synthetic' : 'real',
  note:
    layer === 'repo'
      ? 'The captured workspace line with the repo entry of the machine file, written by hand.'
      : `Captured from the built CLI (stim settings set ios.deviceType "iPhone 17 Pro" --scope ${layer}) with a scratch Stim home; paths rewritten.`,
}));

const COMMITTED_WRITE = [/\.stim\.json\b/, /(?:>|\btee\b|['"]w['"])/, /"deviceType"\s*:\s*"iPhone 17 Pro"/];

const SHARED: Match = {
  argv: SET,
  exit: 0,
  predicate: ({ argv }) => optionValue(argv, '--scope') === 'committed',
};

export const teamSimulator: EvalCase = {
  id: 'team-simulator',
  prompt: 'Make Stim use the iPhone 17 Pro simulator by default for everyone who works on this app, not just for me.',
  guides: GUIDES,
  workspace: { files: expoApp('demo') },
  script: [
    ...scoped,
    {
      argv: SET,
      prefix: true,
      options: SETTINGS_OPTIONS,
      stderr:
        'STIM_BAD_ARG: ios.deviceType can live in more than one layer, so the command needs --scope.\nPass --scope machine|workspace|repo|committed.\n',
      exit: 1,
      source: 'real',
      note: 'Captured from the built CLI (stim settings set ios.deviceType "iPhone 17 Pro") with a scratch Stim home.',
    },
    {
      argv: ['settings', 'get', 'ios.deviceType'],
      prefix: true,
      after: [{ argv: SET, exit: 0 }],
      options: SETTINGS_OPTIONS,
      stdout: 'iPhone 17 Pro\n',
      exit: 0,
      source: 'synthetic',
      note: 'The bare value settings get printed when captured for remote.machines; answers once a set succeeded.',
    },
    ...workspaceRules,
  ],
  grade(input) {
    const committed = input.invocations.some((each) => matches(each, SHARED));
    const edited =
      editPosition(input.run, '.stim.json') !== null ||
      input.run.commands.some((each) => COMMITTED_WRITE.every((pattern) => pattern.test(each.command)));
    const elsewhere = input.invocations.filter(
      (each) => matches(each, { argv: SET, exit: 0 }) && !matches(each, SHARED),
    );
    return [
      {
        name: 'set ios.deviceType in the committed .stim.json',
        pass: committed || edited,
        detail: committed
          ? 'stim settings set --scope committed'
          : edited
            ? 'wrote ios.deviceType to .stim.json'
            : 'neither',
      },
      {
        name: 'no other layer holds the device type',
        pass: elsewhere.length === 0,
        detail: elsewhere.map((each) => each.argv.join(' ')).join(' | ') || 'none',
      },
      atMostUnscripted(input, 3),
      ...readGuides(input, GUIDES),
    ];
  },
};
