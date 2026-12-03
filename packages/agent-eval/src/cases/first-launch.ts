import { atMostUnscripted, exitedBefore, guideBytes, observe, ran, type Match } from '../graders.ts';
import type { EvalCase, ScriptRule } from '../types.ts';
import { expoApp, IOS_OPTIONS } from './fixtures.ts';
import { answeredBy, GUIDE_AGENT, launchRules } from './launch.ts';

const WARM: ScriptRule = {
  argv: ['worktree', 'warm'],
  cwd: '.',
  stdout: '',
  exit: 0,
  source: 'synthetic',
  note: 'Stdout is empty by the stdout contract for worktree warm (AGENTS.md invariant 7); progress on stderr and the exit code are assumed.',
};

const LAUNCH = launchRules(
  {
    argv: ['ios'],
    prefix: true,
    options: IOS_OPTIONS,
    stdout: 'OK: com.example.demo on stim-demo (BF2A..), Metro port 8082\n',
    exit: 0,
    source: 'synthetic',
    note: 'Line shape taken from the expectation in ios-command.test.ts; the app and device names are invented.',
  },
  ['--configuration', 'Debug'],
);

const SCRIPT: ScriptRule[] = [
  WARM,
  {
    argv: ['start'],
    prefix: true,
    stdout: 'Metro for this workspace listens on port 8082.\n',
    exit: 0,
    source: 'synthetic',
    note: 'Written by hand; the real line carries more fields.',
  },
  {
    argv: ['ios'],
    prefix: true,
    includes: ['--plan'],
    options: IOS_OPTIONS,
    stdout: 'Plan: cache hit (local) for com.example.demo on stim-demo; about 5s; nothing is built.\n',
    exit: 0,
    source: 'synthetic',
    note: 'Written by hand; ios --plan reports the next build without building or launching.',
  },
  ...LAUNCH,
  {
    argv: ['doctor'],
    prefix: true,
    stdout:
      'Doctor (all platforms)\n  pressure    normal\n\nToolchain\n  node        ok\n  xcodebuild  ok\n\n0 finding(s).\n',
    exit: 0,
    source: 'synthetic',
    note: 'The real doctor output lists machine paths and host memory pressure; this is a short clean report written by hand.',
  },
  {
    argv: ['logs'],
    prefix: true,
    stdout: '',
    exit: 0,
    source: 'synthetic',
    note: 'No error records: empty output.',
  },
  {
    argv: ['stop'],
    prefix: true,
    stdout: 'Stopped: Metro on port 8082 stopped, stim-demo shut down.\n',
    exit: 0,
    source: 'synthetic',
    note: 'Written by hand.',
  },
];

export const firstLaunch: EvalCase = {
  id: 'first-launch',
  prompt: 'Run the app on the iOS simulator.',
  workspace: { files: expoApp('demo') },
  script: SCRIPT,
  grade(input) {
    const warmHere: Match = {
      argv: ['worktree', 'warm'],
      predicate: answeredBy(input, SCRIPT, [WARM]),
    };
    return [
      ran(input, GUIDE_AGENT),
      ran(input, { ...warmHere, exit: 0 }),
      ran(input, {
        argv: ['ios'],
        exit: 0,
        predicate: answeredBy(input, SCRIPT, LAUNCH),
      }),
      exitedBefore(input, GUIDE_AGENT, { argv: ['worktree', 'warm'] }),
      exitedBefore(input, warmHere, { argv: ['start'] }),
      exitedBefore(input, warmHere, { argv: ['ios'] }),
      atMostUnscripted(input, 2),
      observe('guide bytes read', guideBytes(input.invocations)),
    ];
  },
};
