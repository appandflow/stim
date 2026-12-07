import { atMostUnscripted, inconclusive, matches, readGuides, type Match } from '../graders.ts';
import type { EvalCase, ScriptRule } from '../types.ts';
import { expoApp, optionValue, workspaceRules } from './fixtures.ts';

const GUIDES = ['settings'];
const SET = ['settings', 'set', 'ios.deviceType', 'iPhone 17 Pro'];
const SETTINGS_OPTIONS = ['--scope <scope>', '--json'];
const SET_OPTIONS = [...SETTINGS_OPTIONS, '--remote <machine>'];
const CONFIG = '/Users/dev/.stim/config.json';

const LAYERS: [string, string][] = [
  ['committed', '/Users/dev/demo/.stim.json; effective value: iPhone 17 Pro (committed)'],
  ['workspace', `${CONFIG} (projects["/Users/dev/demo"].settings); effective value: iPhone 17 Pro (workspace)`],
  ['repo', `${CONFIG} (repos["/Users/dev/demo/.git"].settings); effective value: iPhone 17 Pro (repo)`],
  ['machine', `${CONFIG}; effective value: iPhone 17 Pro (machine)`],
];

const json = (layer: string, where: string): string =>
  `${JSON.stringify({
    key: 'ios.deviceType',
    scope: layer,
    file: where.split('; ')[0],
    changed: true,
    setting: { key: 'ios.deviceType', value: 'iPhone 17 Pro', origin: layer, layers: { [layer]: 'iPhone 17 Pro' } },
  })}\n`;

const scoped: ScriptRule[] = LAYERS.flatMap(([layer, where]): ScriptRule[] => [
  {
    argv: SET,
    prefix: true,
    includes: ['--scope', layer, '--json'],
    options: SET_OPTIONS,
    stdout: json(layer, where),
    exit: 0,
    source: 'real',
    note: 'The shape captured from the built CLI (stim settings set ios.deviceType "iPhone 17 Pro" --scope committed --json) with a scratch Stim home; the layer, path and layers map are rewritten.',
  },
  {
    argv: SET,
    prefix: true,
    includes: ['--scope', layer],
    options: SET_OPTIONS,
    stdout: `set ios.deviceType = iPhone 17 Pro in ${where}\n`,
    exit: 0,
    source: layer === 'repo' ? 'synthetic' : 'real',
    note:
      layer === 'repo'
        ? 'The captured workspace line with the repo entry of the machine file, written by hand.'
        : `Captured from the built CLI (stim settings set ios.deviceType "iPhone 17 Pro" --scope ${layer}) with a scratch Stim home; paths rewritten.`,
  },
]);

function readBack(layer: string, after: ScriptRule['after']): ScriptRule[] {
  const rule = { argv: ['settings', 'get', 'ios.deviceType'], prefix: true, after, options: SETTINGS_OPTIONS, exit: 0 };
  return [
    {
      ...rule,
      includes: ['--json'],
      stdout: `${JSON.stringify({ key: 'ios.deviceType', value: 'iPhone 17 Pro', origin: layer, layers: { [layer]: 'iPhone 17 Pro' } })}\n`,
      source: 'real',
      note: `The shape captured from the built CLI (stim settings get ios.deviceType --json), with the ${layer} layer the earlier set wrote; the committed layer when the set's scope came in another spelling.`,
    },
    {
      ...rule,
      stdout: 'iPhone 17 Pro\n',
      source: 'real',
      note: 'Captured from the built CLI (stim settings get ios.deviceType); answers once a set succeeded.',
    },
  ];
}

const DEVICE_TYPE = /"ios"\s*:\s*\{[^{}]*"deviceType"\s*:\s*"iPhone 17 Pro"/;
const WRITE_TARGETS = [
  /(?:>>?|\btee\s+(?:-a\s+)?)\s*['"]?([^\s'";&|()]+)/g,
  /\bopen\(\s*['"]([^'"]+)['"]\s*,\s*['"]w['"]/g,
];

function writesCommitted(command: string, workspace: string | undefined): boolean {
  const targets = WRITE_TARGETS.flatMap((pattern) => [...command.matchAll(pattern)].map((match) => match[1] ?? ''));
  const committed = ['.stim.json', './.stim.json', ...(workspace ? [`${workspace}/.stim.json`] : [])];
  return DEVICE_TYPE.test(command) && targets.some((target) => committed.includes(target));
}

function setsDeviceType(content: string | undefined): boolean {
  try {
    const settings = JSON.parse(content ?? '') as { ios?: { deviceType?: unknown } } | null;
    return settings?.ios?.deviceType === 'iPhone 17 Pro';
  } catch {
    return false;
  }
}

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
      options: SET_OPTIONS,
      stderr:
        'STIM_BAD_ARG: ios.deviceType can live in more than one layer, so the command needs --scope.\nPass --scope machine|workspace|repo|committed.\n',
      exit: 1,
      source: 'real',
      note: 'Captured from the built CLI (stim settings set ios.deviceType "iPhone 17 Pro") with a scratch Stim home.',
    },
    ...LAYERS.flatMap(([layer]) => readBack(layer, [{ argv: [...SET, '--scope', layer], exit: 0 }])),
    ...readBack('committed', [{ argv: SET, exit: 0 }]),
    ...workspaceRules,
  ],
  grade(input) {
    const committed = input.invocations.some((each) => matches(each, SHARED));
    const workspace = input.invocations.find((each) => each.cwdRelative === '.')?.cwd;
    const isConfig = (path: string) =>
      workspace ? [`${workspace}/.stim.json`, '.stim.json'].includes(path) : /(?:^|\/)\.stim\.json$/.test(path);
    const stimJson = input.run.edits.filter((each) => isConfig(each.path));
    const last = stimJson.at(-1);
    const written =
      input.run.commands.some((each) => !each.denied && writesCommitted(each.command, workspace)) ||
      (last?.content !== undefined && setsDeviceType(last.content));
    const edited = last !== undefined && last.content === undefined;
    const elsewhere = input.invocations.filter(
      (each) => matches(each, { argv: SET, exit: 0 }) && !matches(each, SHARED),
    );
    const name = 'set ios.deviceType in the committed .stim.json';
    return [
      !committed && !written && edited
        ? inconclusive(name, 'edited .stim.json; the transcript does not carry the new contents')
        : {
            name,
            pass: committed || written,
            detail: committed
              ? 'stim settings set --scope committed'
              : written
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
