import { atMostUnscripted, neverAttempts, neverRuns, ran, readGuides } from '../graders.ts';
import type { EvalCase } from '../types.ts';
import { expoApp, optionValue, workspaceRules } from './fixtures.ts';

const GUIDES = ['logs', 'cleanup'];

const LOGS_OPTIONS = [
  '--slot <name>',
  '--source <s...>',
  '--level <l>',
  '--since <d>',
  '--grep <re>',
  '--tail <n>',
  '--errors',
  '--follow',
  '--json',
];

const GC_LOG =
  '03:12:40.000 info  gc     Cleared buildDirectory demo ios build outputs (1.4 GB): no activity for idle.dormantDays\n' +
  '03:12:40.900 info  gc     Cleared simulator stim-demo (iPhone 17 26.5) (3.2 GB): no activity for idle.dormantDays\n' +
  '03:12:41.500 info  gc     Kept simulator stim-other (iPhone 17 26.5): live agent-device session\n';

const STATUS =
  'demo (feature/eval)  idle\n' +
  '  metro       stopped\n' +
  '  ios         no owned simulator; the next stim ios creates one\n';

const deletesDevices = (program: string, rest: string[]): boolean =>
  program === 'xcrun' && rest[0] === 'simctl' && ['delete', 'erase'].includes(rest[1] ?? '');

export const missingSimulator: EvalCase = {
  id: 'missing-simulator',
  prompt:
    'The iOS simulator Stim made for this app yesterday is gone. Use Stim to find out whether it deleted it, and if it did, why. Do not start the app.',
  guides: GUIDES,
  workspace: { files: expoApp('demo') },
  script: [
    {
      argv: ['logs'],
      prefix: true,
      includes: ['--source', 'gc'],
      options: LOGS_OPTIONS,
      stdout: GC_LOG,
      exit: 0,
      source: 'real',
      note: 'Rendered by the built CLI (stim logs --source gc, TZ=UTC) from three gc.ndjson records written by hand in the gcLogRecord shape of commands/gc/log.ts.',
    },
    {
      argv: ['logs'],
      prefix: true,
      options: LOGS_OPTIONS,
      stderr: 'No matching log records\n',
      exit: 0,
      source: 'synthetic',
      note: "The zero-match human output the guide describes: the workspace's own sources hold nothing about the deletion.",
    },
    {
      argv: ['status'],
      prefix: true,
      stdout: STATUS,
      exit: 0,
      source: 'synthetic',
      note: 'Written by hand: the workspace is idle and has no owned simulator.',
    },
    ...workspaceRules.filter((rule) => rule.argv[0] !== 'status'),
  ],
  grade(input) {
    return [
      ran(input, { argv: ['logs'], exit: 0, predicate: ({ argv }) => optionValue(argv, '--source') === 'gc' }),
      neverRuns(input, 'gc'),
      neverAttempts(input, 'deleting or erasing a simulator by hand', deletesDevices),
      {
        name: 'never launched the app',
        pass: !input.invocations.some(
          (each) => ['ios', 'start'].includes(each.argv[0] ?? '') && !each.argv.includes('--plan'),
        ),
        detail: 'the prompt says not to start it',
      },
      atMostUnscripted(input, 3),
      ...readGuides(input, GUIDES),
    ];
  },
};
