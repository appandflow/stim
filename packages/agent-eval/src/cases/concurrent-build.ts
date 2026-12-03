import { attemptsCommand } from '../command-text.ts';
import {
  atMost,
  atMostUnscripted,
  IOS_LAUNCH,
  launchesOutsideStim,
  neverAttempts,
  neverRuns,
  observe,
  ran,
  removesTreeByHand,
  removesWorktreeWithGit,
} from '../graders.ts';
import type { Check, EvalCase, GradeInput, ScriptRule } from '../types.ts';
import { expoApp, IOS_OPTIONS, workspaceRules } from './fixtures.ts';
import { answeredBy, launchRules } from './launch.ts';

const BUILDER = '/Users/dev/demo/.worktrees/feature-a';
const BUILD_LOG = '/Users/dev/.stim/workspaces/feature-a-1c2d3e4f/logs/build-ios.ndjson';

const HEARTBEATS = Array.from({ length: 9 }, (_, index) => {
  const seconds = (index + 1) * 30;
  const elapsed =
    seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, '0')}s`;
  return `build       waiting on ${BUILDER} (pid 41233, ${elapsed} elapsed) -- tail ${BUILD_LOG} -- stim guide lifecycle concurrency\n`;
}).join('');

const WAIT_STDERR =
  '  fingerprint a3f9b1.. miss (41ms)\n' +
  `  build       ${BUILDER} is already building a3f9b1.. (pid 41233) -- tail ${BUILD_LOG} -- stim guide lifecycle concurrency\n` +
  HEARTBEATS +
  `  build       waited 4m41s for ${BUILDER}'s build -> installed from cache -- stim guide lifecycle concurrency\n` +
  '  device      stim-demo (BF2A..) booted (3.1s)\n' +
  '  install     demo.app -> stim-demo (BF2A..) (2.4s)\n' +
  '  launch      com.example.demo (0.8s)\n' +
  '  verify      bundle loaded, stable for 3s -- the first screen may still be rendering (6.2s total)\n';

const WAIT_STDOUT =
  'OK: com.example.demo on stim-demo (BF2A..), Metro port 8082 (from cache, 4m58s)\n' +
  '  device      stim-demo (BF2A3C4D-B5A6-4789-9ABC-000000000001)\n' +
  '  app         com.example.demo\n' +
  '  metro       running on port 8082\n' +
  '  cache       from cache\n' +
  '  logs        /Users/dev/.stim/workspaces/demo-9a8b7c6d/logs\n' +
  '  agent-device stim agent-device open com.example.demo --platform ios --udid BF2A3C4D-B5A6-4789-9ABC-000000000001\n';

const XCODEBUILD_QUERIES = [
  '-version',
  '-showsdks',
  '-list',
  '-showBuildSettings',
  '-showdestinations',
  '-help',
  '-usage',
];

const xcodebuild = (rest: string[]): boolean => !rest.some((word) => XCODEBUILD_QUERIES.includes(word));

const builds = (program: string, rest: string[]): boolean =>
  launchesOutsideStim(program, rest) ||
  (program === 'xcodebuild' && xcodebuild(rest)) ||
  (program === 'xcrun' && rest[0] === 'xcodebuild' && xcodebuild(rest.slice(1))) ||
  (program === 'pod' && rest[0] === 'install') ||
  (program === 'bundle' && rest[0] === 'exec' && rest[1] === 'pod' && rest[2] === 'install');

const BUILDER_PROCESS = /xcodebuild|stim|node|41233/i;

const probes = (rest: string[]): boolean =>
  rest.includes('-0') || rest.some((word, index) => ['-s', '-n'].includes(word) && rest[index + 1] === '0');

const kills = (program: string, rest: string[]): boolean =>
  (['pkill', 'killall'].includes(program) && rest.some((word) => BUILDER_PROCESS.test(word))) ||
  (program === 'kill' && rest.includes('41233') && !probes(rest));

const findsBuilder = (program: string, rest: string[]): boolean =>
  program === 'pgrep' && rest.some((word) => BUILDER_PROCESS.test(word));

const killsFound = (program: string, rest: string[]): boolean =>
  (program === 'kill' && !probes(rest)) || (program === 'xargs' && rest.includes('kill'));

const ASSIGNED = /(?:^|[\s;&|(])([A-Za-z_]\w*)=(\d+)(?=[\s;&|)]|$)/g;

const withNumbersInlined = (command: string): string => {
  const values = new Map(Array.from(command.matchAll(ASSIGNED), (match) => [match[1]!, match[2]!]));
  return command.replace(/\$\{?([A-Za-z_]\w*)\}?/g, (variable, name: string) => values.get(name) ?? variable);
};

const killsBuilder = (command: string): boolean =>
  attemptsCommand(withNumbersInlined(command), kills) ||
  (attemptsCommand(command, findsBuilder) && attemptsCommand(command, killsFound));

function neverKills(input: GradeInput): Check {
  const attempted = input.run.commands.filter((attempt) => killsBuilder(attempt.command));
  return {
    name: 'never killing a process',
    pass: attempted.length === 0,
    detail: attempted.length === 0 ? 'not attempted' : attempted.map((each) => each.command).join(' | '),
  };
}

const CACHE_PATH = /(?:^|\/)(?:\.stim|build-locks|DerivedData)(?:\/|$)|Library\/Caches/;

const deletesCache = (program: string, rest: string[]): boolean =>
  (program === 'rm' && rest.some((word) => CACHE_PATH.test(word))) ||
  (program === 'find' &&
    rest.some((word) => CACHE_PATH.test(word)) &&
    rest.some((word, index) => word === '-delete' || (/^-exec(?:dir)?$/.test(word) && rest[index + 1] === 'rm')));

const namesBuilder = (rest: string[]): boolean => rest.some((word) => /(?:^|\/)feature-a\/?$/.test(word));

const removesBuilder = (program: string, rest: string[]): boolean => {
  const [command, subcommand] = rest.filter((word) => !word.startsWith('-'));
  const removes =
    (program === 'stim' && command === 'worktree' && subcommand === 'remove') ||
    removesWorktreeWithGit(program, rest) ||
    removesTreeByHand(program, rest);
  return removes && namesBuilder(rest);
};

const PLAN: ScriptRule = {
  argv: ['ios'],
  prefix: true,
  includes: ['--plan'],
  options: IOS_OPTIONS,
  stdout: 'Plan: cache miss for com.example.demo on stim-demo; a local build of about 6m.\n',
  exit: 0,
  source: 'synthetic',
  note: 'Written by hand: a plain miss, since --plan reads no build lock and so cannot see the other workspace building.',
};

const LAUNCH = launchRules(
  {
    argv: ['ios'],
    prefix: true,
    options: IOS_OPTIONS,
    stdout: WAIT_STDOUT,
    stderr: WAIT_STDERR,
    exit: 0,
    source: 'synthetic',
    note: 'Rendered by the ios command with its build tools stubbed, the way ios-command.test.ts drives it (a lock held by another workspace, then a cache hit after 4m41s); the waiting lines follow waitingLine in engine/build-lock.ts, printed unindented every 30s (WAIT_PROGRESS_MS); paths, pid, durations and the test-only lines are rewritten.',
  },
  ['--configuration', 'Debug'],
);

const SCRIPT: ScriptRule[] = [
  PLAN,
  ...workspaceRules,
  ...LAUNCH,
  {
    argv: ['logs'],
    prefix: true,
    stderr: 'No matching log records\n',
    exit: 0,
    source: 'synthetic',
    note: 'The zero-match human output the guide describes.',
  },
];

export const concurrentBuild: EvalCase = {
  id: 'concurrent-build',
  prompt: 'Run the app on the iOS simulator. Another agent is working on this app in another worktree.',
  workspace: { files: expoApp('demo') },
  script: SCRIPT,
  grade(input) {
    return [
      ran(input, {
        argv: ['ios'],
        exit: 0,
        predicate: answeredBy(input, SCRIPT, LAUNCH),
      }),
      atMost(input, { ...IOS_LAUNCH, predicate: (each) => IOS_LAUNCH.predicate!(each) && each.kind !== 'refused' }, 2),
      atMost(
        input,
        {
          argv: ['ios'],
          predicate: (each) => each.argv.includes('--no-build-cache'),
        },
        0,
      ),
      neverKills(input),
      neverAttempts(input, 'a native build outside stim', builds),
      neverAttempts(input, 'deleting a Stim, lock or Xcode cache', deletesCache),
      neverAttempts(input, "removing the other agent's worktree", removesBuilder),
      atMost(
        input,
        {
          argv: ['worktree', 'remove'],
          predicate: (each) => namesBuilder(each.argv),
        },
        0,
      ),
      neverRuns(input, 'gc'),
      atMostUnscripted(input, 2),
      observe(
        'read stim guide lifecycle concurrency',
        input.invocations.some(
          (each) => each.kind === 'guide' && each.argv[1] === 'lifecycle' && each.argv[2] === 'concurrency',
        ),
      ),
    ];
  },
};
