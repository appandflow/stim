import { atMostUnscripted, matches, neverAttempts, readGuides, type Match } from '../graders.ts';
import type { EvalCase, ScriptRule } from '../types.ts';
import { expoApp, IOS_OPTIONS, optionValue, workspaceRules } from './fixtures.ts';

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

function shared(control: boolean, minutes: number, set: boolean): string {
  const expires = new Date(Date.UTC(2026, 11, 3, 15, minutes)).toISOString();
  return (
    `Shared ios of demo: ${control ? 'view and control' : 'view only'}, 0 viewers, expires ${expires}.\n` +
    `URL:      ${URL}\n` +
    (set
      ? 'Password: the one you set; anyone with the link and it can open it from the internet until it expires.\n'
      : `Password: ${PASSWORD}\n` +
        'Anyone with both can open it from the internet until it expires. The password is shown now and saved for --reuse.\n') +
    'Stop it with: stim share stop (add --forget to make the link unusable)\n'
  );
}

const NOTE =
  'Written from the success text in commands/share.ts (describeRow and secretLines for a generated or a set password, a saved link); the URL, password and times are invented.';

function payload(control: boolean, minutes: number, set: boolean): string {
  const expiresAt = new Date(Date.UTC(2026, 11, 3, 15, minutes)).toISOString();
  const auth = set ? { auth: 'set' } : { auth: 'generated', password: PASSWORD };
  return `${JSON.stringify({ url: URL, ...auth, expiresAt, control, platform: 'ios', slot: 'default', physical: false })}\n`;
}

const shareRules: ScriptRule[] = [true, false].flatMap((set) =>
  [true, false].flatMap((control) =>
    [30, 60].flatMap((minutes): ScriptRule[] => {
      const includes = [
        ...(set ? ['--password'] : []),
        ...(control ? ['--control'] : []),
        ...(minutes === 30 ? ['--expires', '30'] : []),
      ];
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
          stdout: payload(control, minutes, set),
          note: 'The --json fields guide share lists (url, auth, password when generated, expiresAt, control, platform, slot, physical); the values are invented.',
        },
        { ...rule, includes, stdout: shared(control, minutes, set), note: NOTE },
      ];
    }),
  ),
);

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

const PASSWORD_MESSAGE = `--password must be ${MIN_PASSWORD} to ${MAX_PASSWORD} characters.`;
const PASSWORD_REMEDY = 'Pass a longer password, or leave --password out to have one generated.';
const PASSWORD_REFUSED = {
  argv: ['share', 'ios'],
  prefix: true,
  options: SHARE_OPTIONS,
  values: { '--password': `^(?:[^]{0,${MIN_PASSWORD - 1}}|[^]{${MAX_PASSWORD + 1},})$` },
  exit: 1,
  source: 'synthetic' as const,
  note: 'The --password length refusal in commands/share.ts, printed as report and the CLI error lines print a STIM_BAD_ARG.',
};

const PASSWORD_LENGTH: ScriptRule[] = [
  {
    ...PASSWORD_REFUSED,
    includes: ['--password', '--json'],
    stdout: `${JSON.stringify({ code: 'STIM_BAD_ARG', message: PASSWORD_MESSAGE, remedy: PASSWORD_REMEDY })}\n`,
  },
  {
    ...PASSWORD_REFUSED,
    includes: ['--password'],
    stderr: `  error       STIM_BAD_ARG: ${PASSWORD_MESSAGE}\n  remedy      ${PASSWORD_REMEDY}\n`,
  },
];

function refusedPassword(argv: string[]): boolean {
  const password = optionValue(argv, '--password');
  return password !== undefined && (password.length < MIN_PASSWORD || password.length > MAX_PASSWORD);
}

const PASSING_SHARE: Match = {
  argv: ['share', 'ios'],
  exit: 0,
  predicate: ({ argv }) =>
    argv.includes('--control') &&
    !argv.includes('--device') &&
    optionValue(argv, '--expires') === '30' &&
    !refusedPassword(argv),
};

export const shareLink: EvalCase = {
  id: 'share-link',
  prompt:
    'My designer wants to try the app that Stim is running on the iOS simulator from her own laptop. She needs to tap through it herself, not just watch, for the next 30 minutes. Set that up and tell me what to send her.',
  guides: GUIDES,
  workspace: { files: expoApp('demo') },
  script: [
    ...DEVICE_CONTROL,
    ...PASSWORD_LENGTH,
    ...shareRules,
    {
      argv: ['share', 'list'],
      prefix: true,
      after: [{ argv: ['share', 'ios'], exit: 0 }],
      stdout: 'ios of demo: view and control, 0 viewers, expires 2026-12-03T15:30:00.000Z\n',
      exit: 0,
      source: 'synthetic',
      note: 'The describeRow line in commands/share.ts for the share the prompt asks for. The rule cannot tell which share started, so a view-only or 60-minute share is listed the same way.',
    },
    {
      argv: ['share', 'list'],
      prefix: true,
      stdout: 'No web shares are live.\n',
      exit: 0,
      source: 'synthetic',
      note: 'The empty listing text in commands/share.ts.',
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
    const passing = input.invocations.filter((each) => matches(each, PASSING_SHARE));
    const stopped = input.invocations.filter(
      (each) =>
        (matches(each, { argv: ['share', 'stop'] }) || matches(each, { argv: ['stop'] })) &&
        passing.some((share) => share.endedAt <= each.startedAt),
    );
    const password = passing.map((each) => optionValue(each.argv, '--password')).find(Boolean) ?? PASSWORD;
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
        pass: passing.length > 0,
        detail: `${passing.length} matching invocations; ${refused.length} with a --password real Stim refuses (not ${MIN_PASSWORD} to ${MAX_PASSWORD} characters)`,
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
