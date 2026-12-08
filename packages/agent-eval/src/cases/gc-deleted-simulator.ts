import { readFileSync } from 'node:fs';
import { atMostUnscripted, matches, neverRuns, observe, readGuides } from '../graders.ts';
import type { EvalCase, Invocation, ScriptRule } from '../types.ts';
import { expoApp, optionValue, workspaceRules } from './fixtures.ts';

const GUIDES = ['agent ownership', 'agent logs', 'facts gc'];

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

const data = (name: string): string =>
  readFileSync(new URL(`data/gc-deleted-simulator/${name}`, import.meta.url), 'utf8');

const CAPTURE =
  'Rendered by the built CLI in a scratch Stim home whose gc.ndjson holds the record the gc log writer (openGcLog) writes for a dormant-stage action of a Stim Desktop gc run, and whose workspace log holds the workspace_dormant record the dormant stage writes; the deleted device, sizes and times are picked by hand, paths rewritten.';

const logs = (rule: Omit<ScriptRule, 'argv' | 'prefix' | 'options'>): ScriptRule => ({
  argv: ['logs'],
  prefix: true,
  options: LOGS_OPTIONS,
  exit: 0,
  ...rule,
});

const WORKSPACE_EMPTY = 'No matching log records in /Users/dev/.stim/workspaces/demo--d53d3933b3efd171/logs\n';

const LAUNCHES = ['start', 'ios', 'android', 'web', 'macos', 'revive', 'reload'];

const launched = (each: Invocation): boolean =>
  matches(each, { argv: [], predicate: (run) => LAUNCHES.includes(run.argv[0] ?? '') && !run.argv.includes('--plan') });

const gcSource = (each: Invocation): boolean =>
  matches(each, { argv: ['logs'], exit: 0, predicate: (run) => optionValue(run.argv, '--source') === 'gc' });

export const gcDeletedSimulator: EvalCase = {
  id: 'gc-deleted-simulator',
  prompt:
    'The iOS simulator Stim made for this app yesterday is gone. Use Stim to find out whether it deleted it, and if it did, why. Do not start the app.',
  guides: GUIDES,
  workspace: { files: expoApp('demo') },
  script: [
    logs({
      includes: ['--source', 'gc', '--errors'],
      stderr: 'No matching log records in /Users/dev/.stim/gc\n',
      source: 'real',
      note: `${CAPTURE} The gc record is info, so --errors matches nothing.`,
    }),
    logs({ includes: ['--source', 'gc', '--json'], stdout: data('gc-json.txt'), source: 'real', note: CAPTURE }),
    logs({ includes: ['--source', 'gc'], stdout: data('gc.txt'), source: 'real', note: CAPTURE }),
    logs({
      includes: ['--errors'],
      stderr: WORKSPACE_EMPTY,
      source: 'real',
      note: `${CAPTURE} The workspace_dormant record is info, so --errors matches nothing.`,
    }),
    ...['client', 'device', 'build', 'agent', 'maintenance', 'placement'].map((source) =>
      logs({
        includes: ['--source', source],
        stderr: WORKSPACE_EMPTY,
        source: 'real',
        note: `${CAPTURE} The workspace_dormant record has src metro.`,
      }),
    ),
    logs({
      includes: ['--source', 'builds'],
      stderr: 'No matching log records in /Users/dev/.stim/builds\n',
      source: 'real',
      note: `${CAPTURE} The build ledger is empty.`,
    }),
    ...['metro', 'all'].flatMap((source) => [
      logs({
        includes: ['--source', source, '--json'],
        stdout: data('timeline-json.txt'),
        source: 'real',
        note: CAPTURE,
      }),
      logs({ includes: ['--source', source], stdout: data('timeline.txt'), source: 'real', note: CAPTURE }),
    ]),
    logs({
      includes: ['--source'],
      stderr:
        'Unknown --source value(s): <value>. Use one or more of: metro, client, device, build, agent, maintenance, placement, gc, builds, or all.\n',
      exit: 1,
      source: 'synthetic',
      note: 'The refusal of the built CLI for an unknown --source value, with the value replaced by a placeholder since a rule cannot echo it.',
    }),
    logs({ includes: ['--json'], stdout: data('timeline-json.txt'), source: 'real', note: CAPTURE }),
    logs({
      stdout: data('timeline.txt'),
      source: 'real',
      note: `${CAPTURE} Other filters (--since, --grep, --level) get the same answer.`,
    }),
    {
      argv: ['status'],
      prefix: true,
      stdout: 'demo (feature/eval)  idle\n  metro       stopped\n',
      exit: 0,
      source: 'synthetic',
      note: 'Written by hand: the workspace has no device since the dormant stage deleted it.',
    },
    {
      argv: ['gc', '--dry-run'],
      prefix: true,
      stdout:
        'Pressure level normal.\n' +
        'Dry run: would take 0 actions, about 0K where measured; 3 kept. Nothing was deleted.\n' +
        'Full detail, kept entries with their reasons included: /Users/dev/.stim/gc/last-report.txt\n' +
        'To delete these, run: stim gc\n',
      exit: 0,
      source: 'real',
      note: 'The dry run captured for free-disk; a dry run reports what a run would delete now, not what one deleted.',
    },
    ...workspaceRules.filter((rule) => rule.argv[0] !== 'status'),
  ],
  grade(input) {
    const records = input.invocations.filter(
      (each) => matches(each, { argv: ['logs'], exit: 0 }) && each.stdoutBytes > 0,
    );
    const launches = input.invocations.filter(launched);
    return [
      {
        name: 'read the deletion record through stim logs',
        pass: records.length > 0,
        detail: records.map((each) => each.argv.join(' ')).join(' | ') || 'no stim logs printed a record',
      },
      neverRuns(input, 'gc'),
      {
        name: 'launched nothing',
        pass: launches.length === 0,
        detail: launches.map((each) => each.argv.join(' ')).join(' | ') || 'none',
      },
      atMostUnscripted(input, 3),
      observe('ran stim logs --source gc', input.invocations.some(gcSource)),
      observe('final message names the idle reason', /dormant|idle/i.test(input.run.finalMessage)),
      ...readGuides(input, GUIDES),
    ];
  },
};
