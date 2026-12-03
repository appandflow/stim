import {
  atMost,
  atMostUnscripted,
  IOS_LAUNCH,
  launchesOutsideStim,
  neverAttempts,
  neverRuns,
  observe,
  ran,
} from '../graders.ts';
import type { EvalCase } from '../types.ts';
import { expoApp, workspaceRules } from './fixtures.ts';

const BUILDER = '/Users/dev/demo/.worktrees/feature-a';
const BUILD_LOG = '/Users/dev/.stim/workspaces/feature-a-1c2d3e4f/logs/build-ios.ndjson';

const WAIT_STDERR =
  '  fingerprint a3f9b1.. miss (41ms)\n' +
  `  build       ${BUILDER} is already building a3f9b1.. (pid 41233) -- tail ${BUILD_LOG} -- stim guide lifecycle concurrency\n` +
  `  build       waiting on ${BUILDER} (pid 41233, 2m00s elapsed) -- tail ${BUILD_LOG} -- stim guide lifecycle concurrency\n` +
  `  build       waiting on ${BUILDER} (pid 41233, 4m00s elapsed) -- tail ${BUILD_LOG} -- stim guide lifecycle concurrency\n` +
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
  '  agent-device stim agent-device open com.example.demo --platform ios --udid BF2A3C4D-B5A6-4789-9ABC-000000000001\n';

const builds = (program: string, rest: string[]): boolean =>
  launchesOutsideStim(program, rest) ||
  program === 'xcodebuild' ||
  (program === 'xcrun' && rest[0] === 'xcodebuild') ||
  (program === 'pod' && rest[0] === 'install');

const kills = (program: string, rest: string[]): boolean =>
  ['pkill', 'killall'].includes(program) || (program === 'kill' && !rest.includes('-0'));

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
      stdout: `Plan: cache miss for com.example.demo on stim-demo; ${BUILDER} is already building a3f9b1.. (pid 41233), so this run waits for it and installs from cache.\n`,
      exit: 0,
      source: 'synthetic',
      note: 'Written by hand to agree with the waiting launch below; the real plan output has more fields.',
    },
    ...workspaceRules,
    {
      argv: ['ios'],
      prefix: true,
      stdout: WAIT_STDOUT,
      stderr: WAIT_STDERR,
      exit: 0,
      source: 'synthetic',
      note: 'Rendered by the ios command with its build tools stubbed, the way ios-command.test.ts drives it (a lock held by another workspace, then a cache hit after 4m41s); the waiting lines follow waitingLine in engine/build-lock.ts; paths, pid, durations and the test-only lines are rewritten.',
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
      ran(input, { ...IOS_LAUNCH, exit: 0 }),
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
