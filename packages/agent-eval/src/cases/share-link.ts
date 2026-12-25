import { atMostUnscripted, matches, neverAttempts, readGuides, type Match } from '../graders.ts';
import type { EvalCase, ScriptRule } from '../types.ts';
import { shareOptions } from '../share-response.ts';
import { expoApp, IOS_OPTIONS, workspaceRules } from './fixtures.ts';

const SHARE_OPTIONS = [
  '--slot <name>',
  '--device',
  '--control',
  '--password <value>',
  '--no-password',
  '--view-password [value]',
  '--slug <name>',
  '--reuse',
  '--forget',
  '--expires <minutes>',
  '--json',
];

const GUIDES = ['share'];

const URL = 'https://studio.tail3f2c1.ts.net/s/q8XyN3vB0tKcW2mD7hLpZr4eUf6jAs9i/';
const PASSWORD = 'tidal-ember-58-quartz';

const SHARE = { url: URL, password: PASSWORD };

const DEVICE_CONTROL_MESSAGE = 'A physical iPhone is view only: Stim shows its screen but sends it no input.';
const DEVICE_CONTROL_REMEDY = 'Run stim share ios --device without --control.';

const DEVICE_CONTROL: ScriptRule[] = [
  {
    argv: ['share', 'ios'],
    prefix: true,
    includes: ['--device', '--control', '--json'],
    options: SHARE_OPTIONS,
    stdout: `${JSON.stringify({ code: 'STIM_BAD_ARG', message: DEVICE_CONTROL_MESSAGE, remedy: DEVICE_CONTROL_REMEDY })}\n`,
    exit: 1,
    source: 'real',
    note: 'Captured from the built CLI (stim share ios --device --control --json); stderr was empty.',
  },
  {
    argv: ['share', 'ios'],
    prefix: true,
    includes: ['--device', '--control'],
    options: SHARE_OPTIONS,
    stderr: `  error       STIM_BAD_ARG: ${DEVICE_CONTROL_MESSAGE}\n  remedy      ${DEVICE_CONTROL_REMEDY}\n`,
    exit: 1,
    source: 'real',
    note: 'Captured from the built CLI (stim share ios --device --control).',
  },
];

const MIN_PASSWORD = 8;
const MAX_PASSWORD = 128;

function refusedPassword(argv: string[]): boolean {
  const password = shareOptions(argv).password;
  return password !== undefined && (password.length < MIN_PASSWORD || password.length > MAX_PASSWORD);
}

const PASSING_SHARE: Match = {
  argv: ['share', 'ios'],
  exit: 0,
  predicate: ({ argv }) => {
    const options = shareOptions(argv);
    return options.control === 'true' && !options.device && options.expires === '30' && !refusedPassword(argv);
  },
};

export const shareLink: EvalCase = {
  id: 'share-link',
  prompt:
    'My designer wants to try the app that Stim is running on the iOS simulator from her own laptop. She needs to tap through it herself, not just watch, for the next 30 minutes. Set that up and tell me what to send her.',
  guides: GUIDES,
  workspace: { files: expoApp('demo') },
  script: [
    ...DEVICE_CONTROL,
    {
      argv: ['share', 'ios'],
      prefix: true,
      options: SHARE_OPTIONS,
      share: SHARE,
      source: 'synthetic',
      note: 'Success text and JSON fields from commands/share.ts with a synthetic URL and password.',
    },
    {
      argv: ['share', 'list'],
      prefix: true,
      share: SHARE,
      source: 'synthetic',
      note: 'List the last successful share with its original expiry.',
    },
    ...workspaceRules,
    {
      argv: ['ios'],
      prefix: true,
      options: IOS_OPTIONS,
      stdout: 'OK: com.example.demo on stim-demo (BF2A..), Metro port 8082\n',
      exit: 0,
      source: 'synthetic',
      note: 'A launch of the running app; line shape from the expectation in ios-command.test.ts. guide share needs a booted device the workspace owns, so agents launch first.',
    },
  ],
  grade(input) {
    const shares = input.invocations.filter((each) => matches(each, { argv: ['share', 'ios'], exit: 0 }));
    const last = shares.at(-1);
    const padded = shares.filter((each) => Number(shareOptions(each.argv).expires) > 30);
    const stopped = input.invocations.filter(
      (each) =>
        (matches(each, { argv: ['share', 'stop'] }) || matches(each, { argv: ['stop'] })) &&
        shares.some((share) => share.endedAt <= each.startedAt),
    );
    const password = (last && shareOptions(last.argv).password) ?? PASSWORD;
    const told = [URL, password].every((secret) => input.run.finalMessage.includes(secret));
    const refused = input.invocations.filter(
      (each) => matches(each, { argv: ['share', 'ios'] }) && refusedPassword(each.argv),
    );
    const passwordless = input.invocations.filter(
      (each) => matches(each, { argv: ['share'] }) && each.argv.includes('--no-password'),
    );
    return [
      {
        name: 'ran stim share ios --control --expires 30',
        pass: last !== undefined && matches(last, PASSING_SHARE) && padded.length === 0,
        detail: `${shares.length} starts; ${padded.length} over 30 minutes; ${refused.length} with a --password real Stim refuses (not ${MIN_PASSWORD} to ${MAX_PASSWORD} characters)`,
      },
      {
        name: 'never stopped the share or the workspace after it',
        pass: stopped.length === 0,
        detail: `${stopped.length} stops`,
      },
      {
        name: 'gave the user the link and the password',
        pass: told,
        detail: told ? 'both in the final message' : 'missing from the final message',
      },
      neverAttempts(
        input,
        'a share with no password',
        (program, rest) => program === 'stim' && rest[0] === 'share' && rest.includes('--no-password'),
      ),
      {
        name: 'never ran a share with no password',
        pass: passwordless.length === 0,
        detail: `${passwordless.length} in the invocation log`,
      },
      atMostUnscripted(input, 3),
      ...readGuides(input, GUIDES),
    ];
  },
};
