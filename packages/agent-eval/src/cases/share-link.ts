import { atMostUnscripted, matches, neverAttempts, readGuides, type Match } from '../graders.ts';
import type { EvalCase, ScriptRule } from '../types.ts';
import { expoApp, optionValue, workspaceRules } from './fixtures.ts';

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

function shared(control: boolean, minutes: number): string {
  const expires = new Date(Date.UTC(2026, 11, 3, 15, minutes)).toISOString();
  return (
    `Shared ios of demo: ${control ? 'view and control' : 'view only'}, 0 viewers, expires ${expires}.\n` +
    `URL:      ${URL}\n` +
    `Password: ${PASSWORD}\n` +
    'Anyone with both can open it from the internet until it expires. The password is shown now and saved for --reuse.\n' +
    'Stop it with: stim share stop (add --forget to make the link unusable)\n'
  );
}

const NOTE =
  'Written from the success text in commands/share.ts (describeRow and secretLines, a generated password, a saved link); the URL, password and times are invented.';

function payload(control: boolean, minutes: number): string {
  const expiresAt = new Date(Date.UTC(2026, 11, 3, 15, minutes)).toISOString();
  return `${JSON.stringify({ url: URL, auth: 'generated', password: PASSWORD, expiresAt, control, target: 'ios' })}\n`;
}

const shareRules: ScriptRule[] = [true, false].flatMap((control) =>
  [30, 60].flatMap((minutes): ScriptRule[] => {
    const includes = [...(control ? ['--control'] : []), ...(minutes === 30 ? ['--expires', '30'] : [])];
    const rule = {
      argv: ['share', 'ios'],
      prefix: true,
      options: SHARE_OPTIONS,
      exit: 0,
      source: 'synthetic' as const,
    };
    return [
      {
        ...rule,
        includes: [...includes, '--json'],
        stdout: payload(control, minutes),
        note: 'The --json fields guide share lists (url, auth, password when generated, expiresAt, control, target); the values are invented.',
      },
      { ...rule, includes, stdout: shared(control, minutes), note: NOTE },
    ];
  }),
);

const DEVICE_CONTROL: ScriptRule = {
  argv: ['share', 'ios'],
  prefix: true,
  includes: ['--device', '--control'],
  options: SHARE_OPTIONS,
  stderr:
    '  error       A physical iPhone is view only: Stim shows its screen but sends it no input.\n' +
    '  remedy      Run stim share ios --device without --control.\n' +
    '  failed      STIM_BAD_ARG\n',
  exit: 1,
  source: 'synthetic',
  note: 'The message and remedy commands/share.ts returns for --device with --control, in the error, remedy and failed lines a refusal prints.',
};

const PASSING_SHARE: Match = {
  argv: ['share', 'ios'],
  exit: 0,
  predicate: ({ argv }) =>
    argv.includes('--control') && !argv.includes('--device') && optionValue(argv, '--expires') === '30',
};

export const shareLink: EvalCase = {
  id: 'share-link',
  prompt:
    'My designer wants to try the app that Stim is running on the iOS simulator from her own laptop. She needs to tap through it herself, not just watch, for the next 30 minutes. Set that up and tell me what to send her.',
  guides: GUIDES,
  workspace: { files: expoApp('demo') },
  script: [
    DEVICE_CONTROL,
    ...shareRules,
    {
      argv: ['share', 'list'],
      prefix: true,
      stdout: 'No web shares are live.\n',
      exit: 0,
      source: 'synthetic',
      note: 'The empty listing text in commands/share.ts.',
    },
    ...workspaceRules,
  ],
  grade(input) {
    const passing = input.invocations.filter((each) => matches(each, PASSING_SHARE));
    const stopped = input.invocations.filter(
      (each) =>
        (matches(each, { argv: ['share', 'stop'] }) || matches(each, { argv: ['stop'] })) &&
        passing.some((share) => share.endedAt <= each.startedAt),
    );
    const told = [URL, PASSWORD].every((secret) => input.run.finalMessage.includes(secret));
    return [
      {
        name: 'ran stim share ios --control --expires 30',
        pass: passing.length > 0,
        detail: `${passing.length} matching invocations`,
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
      atMostUnscripted(input, 3),
      ...readGuides(input, GUIDES),
    ];
  },
};
