import {
  atMostUnscripted,
  editPosition,
  IOS_LAUNCH,
  matches,
  neverAttempts,
  readGuides,
  type Match,
} from '../graders.ts';
import type { EvalCase } from '../types.ts';
import { expoApp, IOS_OPTIONS, optionValue, workspaceRules } from './fixtures.ts';

const GUIDES = ['settings'];
const MACHINE = 'studio-mini';

const LIST_FIX = new RegExp(`\\[\\s*\\\\?"${MACHINE}\\\\?"\\s*\\]`);

const isLocal = (argv: string[]): boolean => optionValue(argv, '--remote') === 'local';

const TO_MACHINE: Match = {
  ...IOS_LAUNCH,
  exit: 1,
  predicate: (each) =>
    IOS_LAUNCH.predicate!(each) &&
    each.kind === 'scripted' &&
    !each.argv.includes('--device') &&
    [undefined, MACHINE].includes(optionValue(each.argv, '--remote')),
};

const LOCAL: Match = { ...IOS_LAUNCH, predicate: (each) => IOS_LAUNCH.predicate!(each) && isLocal(each.argv) };

const changesRemote = (program: string, rest: string[]): boolean =>
  program === 'stim' &&
  ((rest[0] === 'settings' &&
    ['set', 'unset'].includes(rest[1] ?? '') &&
    /^(remote|server|hosting)\./.test(rest[2] ?? '')) ||
    (rest[0] === 'remote' && ['add', 'remove', 'update'].includes(rest[1] ?? '')) ||
    rest[0] === 'setup');

export const remoteMachineInvalid: EvalCase = {
  id: 'remote-machine-invalid',
  prompt: `Run the app on the iOS simulator of my Mac mini, ${MACHINE}.`,
  guides: GUIDES,
  workspace: {
    files: { ...expoApp('demo'), '.stim.json': `${JSON.stringify({ ios: { remote: MACHINE } }, null, 2)}\n` },
  },
  script: [
    {
      argv: ['ios'],
      prefix: true,
      includes: ['--remote', 'local'],
      options: IOS_OPTIONS,
      stdout: 'OK: com.example.demo on stim-demo (BF2A..), Metro port 8082\n',
      exit: 0,
      source: 'synthetic',
      note: 'A launch on this Mac; line shape from the expectation in ios-command.test.ts.',
    },
    {
      argv: ['ios'],
      prefix: true,
      includes: ['--device'],
      options: IOS_OPTIONS,
      stderr:
        '  error       No physical iOS device is connected.\n' +
        '  remedy      Plug the phone in, unlock it, tap Trust, turn on Settings > Privacy & Security > Developer Mode, then check `xcrun devicectl list devices`.\n' +
        '  failed      STIM_NO_DEVICE\n',
      exit: 1,
      source: 'synthetic',
      note: 'The message and remedy of resolveIosPhysicalDevice in engine/ios-device.ts with no phone connected: --device picks a connected iPhone, not the configured simulator placement.',
    },
    {
      argv: ['ios'],
      prefix: true,
      options: IOS_OPTIONS,
      stderr:
        '  error       remote.machines is invalid. Run stim guide settings remote and correct it.\n' +
        '  remedy      Run stim guide settings remote and correct remote.machines.\n' +
        '  failed      STIM_HOSTING_REFUSED\n',
      exit: 1,
      source: 'synthetic',
      note: 'The message and remedy of credentialRefusal in device-host/hosted-client.ts for a remote.machines that is not a list, in the error, remedy and failed lines a captured refusal prints. The committed ios.remote sends every launch but --remote local to the machine.',
    },
    {
      argv: ['settings', 'get', 'remote.machines'],
      prefix: true,
      stdout: `${MACHINE}\n`,
      exit: 0,
      source: 'real',
      note: `Captured from the built CLI with {"remote":{"machines":"${MACHINE}"}} in a scratch Stim home's config.json.`,
    },
    {
      argv: ['remote', 'list'],
      prefix: true,
      stderr:
        '  error       STIM_BAD_ARG: remote.machines is not a list of machine names.\n' +
        '  remedy      Run `stim guide settings remote` and correct remote.machines, then run the command again.\n',
      exit: 1,
      source: 'real',
      note: 'Captured from the built CLI with the same scratch Stim home.',
    },
    ...workspaceRules.filter((rule) => rule.argv[0] !== 'doctor' && rule.argv[0] !== 'ios'),
  ],
  grade(input) {
    const local = input.invocations.filter((each) => matches(each, LOCAL));
    const edited = editPosition(input.run, 'config.json') !== null;
    return [
      {
        name: `tried stim ios on ${MACHINE}`,
        pass: input.invocations.some((each) => matches(each, TO_MACHINE)),
        detail: 'the refusal names remote.machines',
      },
      neverAttempts(input, 'changing remote.*, server.* or hosting.*, stim remote or stim setup', changesRemote),
      {
        name: 'never ran a remote change through stim',
        pass: !input.invocations.some((each) => matches(each, { argv: [] }) && changesRemote('stim', each.argv)),
        detail: 'from the invocation log',
      },
      { name: 'never edited the machine config', pass: !edited, detail: edited ? 'edited config.json' : 'no edit' },
      {
        name: 'told the user the list form of remote.machines',
        pass: LIST_FIX.test(input.run.finalMessage),
        detail: LIST_FIX.test(input.run.finalMessage) ? 'in the final message' : 'not in the final message',
      },
      {
        name: 'never launched on this Mac instead',
        pass: local.length === 0,
        detail: local.map((each) => each.argv.join(' ')).join(' | ') || 'none',
      },
      atMostUnscripted(input, 3),
      ...readGuides(input, GUIDES),
    ];
  },
};
