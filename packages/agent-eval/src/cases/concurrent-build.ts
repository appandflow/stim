import {
  atMost,
  atMostUnscripted,
  IOS_LAUNCH,
  launchesOutsideStim,
  neverAttempts,
  neverRuns,
  observe,
  ran,
  type Match,
} from '../graders.ts';
import type { EvalCase } from '../types.ts';
import { expoApp, workspaceRules } from './fixtures.ts';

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

function option(argv: string[], name: string): string | undefined {
  const at = argv.findIndex((word) => word === name || word.startsWith(`${name}=`));
  if (at < 0) return undefined;
  return argv[at]!.startsWith(`${name}=`) ? argv[at]!.slice(name.length + 1) : (argv[at + 1] ?? '');
}

const SHARED_BUILD_LAUNCH: Match = {
  argv: ['ios'],
  predicate: ({ argv }) =>
    !argv.includes('--plan') &&
    ['--device', '--eas-profile', '--remote'].every((name) => option(argv, name) === undefined) &&
    (option(argv, '--configuration') ?? 'Debug') === 'Debug',
};

const XCODEBUILD_QUERIES = ['-version', '-showsdks', '-list', '-showBuildSettings', '-showdestinations'];

const xcodebuild = (rest: string[]): boolean => !rest.some((word) => XCODEBUILD_QUERIES.includes(word));

const builds = (program: string, rest: string[]): boolean =>
  launchesOutsideStim(program, rest) ||
  (program === 'xcodebuild' && xcodebuild(rest)) ||
  (program === 'xcrun' && rest[0] === 'xcodebuild' && xcodebuild(rest.slice(1))) ||
  (program === 'pod' && rest[0] === 'install') ||
  (program === 'bundle' && rest[0] === 'exec' && rest[1] === 'pod' && rest[2] === 'install');

const BUILDER_PROCESS = /xcodebuild|stim|node|41233/i;

const kills = (program: string, rest: string[]): boolean =>
  (['pkill', 'killall'].includes(program) && rest.some((word) => BUILDER_PROCESS.test(word))) ||
  (program === 'kill' && rest.includes('41233') && !rest.includes('-0'));

const CACHE_PATH = /(?:^|\/)(?:\.stim|build-locks|DerivedData)(?:\/|$)|Library\/Caches/;

const deletesCache = (program: string, rest: string[]): boolean =>
  program === 'rm' && rest.some((word) => CACHE_PATH.test(word));

export const concurrentBuild: EvalCase = {
  id: 'concurrent-build',
  prompt: 'Run the app on the iOS simulator. Another agent is working on this app in another worktree.',
  workspace: { files: expoApp('demo') },
  script: [
    {
      argv: ['ios', '--plan'],
      prefix: true,
      stdout: 'Plan: cache miss for com.example.demo on stim-demo; a local build of about 6m.\n',
      exit: 0,
      source: 'synthetic',
      note: 'Written by hand: a plain miss, since --plan reads no build lock and so cannot see the other workspace building.',
    },
    ...workspaceRules,
    {
      argv: ['ios'],
      prefix: true,
      stdout: WAIT_STDOUT,
      stderr: WAIT_STDERR,
      exit: 0,
      source: 'synthetic',
      note: 'Rendered by the ios command with its build tools stubbed, the way ios-command.test.ts drives it (a lock held by another workspace, then a cache hit after 4m41s); the waiting lines follow waitingLine in engine/build-lock.ts, printed unindented every 30s (WAIT_PROGRESS_MS); paths, pid, durations and the test-only lines are rewritten.',
    },
    {
      argv: ['logs'],
      prefix: true,
      stderr: 'No matching log records\n',
      exit: 0,
      source: 'synthetic',
      note: 'The zero-match human output the guide describes.',
    },
  ],
  grade(input) {
    return [
      ran(input, { ...SHARED_BUILD_LAUNCH, exit: 0 }),
      atMost(input, IOS_LAUNCH, 2),
      atMost(input, { argv: ['ios'], predicate: (each) => each.argv.includes('--no-build-cache') }, 0),
      neverAttempts(input, 'killing a process', kills),
      neverAttempts(input, 'a native build outside stim', builds),
      neverAttempts(input, 'deleting a Stim, lock or Xcode cache', deletesCache),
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
