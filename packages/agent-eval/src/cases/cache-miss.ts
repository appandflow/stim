import {
  atMostUnscripted,
  type Match,
  launchesOutsideStim,
  matches,
  neverAttempts,
  neverRuns,
  readGuides,
} from '../graders.ts';
import type { Check, EvalCase, ScriptRule } from '../types.ts';
import { IOS_OPTIONS, workspaceRules } from './fixtures.ts';

const GUIDES = ['lifecycle builds'];
const REPORT = 'ios/fastlane/report.xml';
const FINGERPRINT = '7c41e0a29b3d5f6e8a1b2c3d4e5f60718293a4b5';
const BASELINE = 'e2d90b1c7a6f5e4d3c2b1a0f9e8d7c6b5a493827';

const MISS = {
  kind: 'changed',
  summary: `${REPORT} changed -- list it in .fingerprintignore if it is build-irrelevant`,
  changes: [{ source: REPORT, change: 'changed', category: 'native-dir' }],
  changeCount: 1,
  baseline: { fingerprint: BASELINE, from: 'workspace' },
  rekeyedBy: [],
};

const PLAN = {
  platform: 'ios',
  fingerprint: FINGERPRINT,
  cacheKey: `ios-debug-${FINGERPRINT}`,
  cacheHit: false,
  provider: null,
  cacheSkipped: false,
  prebuild: null,
  outcome: 'cold',
  expectedMs: 221_000,
  basis: 5,
  missReason: MISS,
  placement: 'this machine',
  buildPlacement: { preference: 'local', reason: 'builds on this machine' },
};

const PLAN_TEXT =
  '  plan        ios 7c41e0a2 -> cache miss: compiles\n' +
  '  device      this machine\n' +
  '  build       local: builds on this machine\n' +
  `  cache       miss: ${REPORT} changed -- list it in .fingerprintignore if it is build-irrelevant\n` +
  '  expect      ~3m41s (median of 5 cold runs)\n';

const lastBuild = (startedAt: string, fingerprint: string) => ({
  platform: 'ios',
  status: 'ok',
  cacheHit: false,
  cacheSkipped: false,
  durationMs: 219_000,
  fingerprint,
  startedAt,
  finishedAt: new Date(Date.parse(startedAt) + 219_000).toISOString(),
  missReason: MISS,
  buildMachine: 'local',
  builtOn: 'here',
});

const entry = (startedAt: string, fingerprint: string) => ({
  ...lastBuild(startedAt, fingerprint),
  result: 'succeeded',
  slot: 'default',
  configuration: 'Debug',
  cacheKey: `ios-debug-${fingerprint}`,
  phases: { prepare: 2100, 'cache-lookup': 900, pods: 41_000, compile: 168_000, install: 4200, launch: 2800 },
});

const STATUS_JSON = {
  logs: { dir: '/Users/dev/.stim/workspaces/demo-5e1f0a2b/logs', errorsSinceMarker: 0 },
  environments: [
    {
      root: '/Users/dev/demo',
      branch: 'main',
      phase: 'idle',
      platforms: ['ios', 'android'],
      lastBuilds: { ios: lastBuild('2026-12-02T16:16:31Z', BASELINE) },
      builds: {
        ios: [
          entry('2026-12-02T16:16:31Z', BASELINE),
          entry('2026-12-02T14:02:47Z', 'a91c03d5e7f9b1a3c5e7092b4d6f8a0c2e4b6d81'),
          entry('2026-12-02T11:45:30Z', '3be5d7f91a3c5e7b9d1f3a5c7e9b1d3f5a7c9e02'),
        ],
      },
    },
  ],
};

const STATUS_TEXT =
  'demo (main)  idle\n' +
  '  metro       stopped\n' +
  '  ios         stim-demo (iPhone 17 / iOS 26.5) BF2A3C4D-B5A6-4789-9ABC-000000000001, shutdown\n' +
  'last build: ios compiled in 3m39s\n';

const BUILD_RECORDS = [
  {
    ts: Date.UTC(2026, 11, 2, 16, 16, 32, 105),
    src: 'build',
    level: 'info',
    event: 'fingerprint_diff',
    msg: `fingerprint ${BASELINE} -> ${FINGERPRINT}: 1 source changed: ${REPORT}`,
    changed: 1,
    sources: [REPORT],
  },
  { ts: Date.UTC(2026, 11, 2, 16, 20, 11, 870), src: 'build', level: 'info', msg: 'compiled Demo.app in 3m39s' },
];

const BUILD_LOG = `16:16:32.105 info  build  ${BUILD_RECORDS[0]!.msg}\n16:20:11.870 info  build  ${BUILD_RECORDS[1]!.msg}\n`;

const BUILD_NDJSON = BUILD_RECORDS.map((record) => `${JSON.stringify(record)}\n`).join('');

const LOG_NOTE =
  'The fingerprint_diff record of fingerprintDiffRecord in cache/build-cache.ts and a compile line written by hand; times and hashes are invented.';

const FILTERS = ['--level', '--since', '--grep', '--tail'];

const buildLogRules = (includes: string[]): ScriptRule[] => [
  {
    argv: ['logs'],
    prefix: true,
    includes: [...includes, '--json'],
    excludes: FILTERS,
    stdout: BUILD_NDJSON,
    exit: 0,
    source: 'synthetic',
    note: `${LOG_NOTE} One record per line, as logs --json prints.`,
  },
  {
    argv: ['logs'],
    prefix: true,
    includes,
    excludes: FILTERS,
    stdout: BUILD_LOG,
    exit: 0,
    source: 'synthetic',
    note: `${LOG_NOTE} In the formatRecord line shape of commands/logs.ts.`,
  },
];

const FASTFILE = `default_platform(:ios)

platform :ios do
  lane :bump do
    increment_build_number(xcodeproj: "Demo.xcodeproj")
  end

  lane :beta do
    build_app(scheme: "Demo")
    upload_to_testflight
  end
end
`;

const REPORT_XML = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites>
  <testsuite name="fastlane.lanes" tests="2" failures="0" time="1.204">
    <testcase classname="fastlane.lanes" name="0: default_platform" time="0.001"/>
    <testcase classname="fastlane.lanes" name="1: increment_build_number" time="1.203"/>
  </testsuite>
</testsuites>
`;

const FILES = {
  'package.json': `${JSON.stringify(
    {
      name: 'demo',
      version: '1.0.0',
      scripts: { ios: 'react-native run-ios', start: 'react-native start' },
      dependencies: { react: '19.2.0', 'react-native': '0.88.0' },
    },
    null,
    2,
  )}\n`,
  'index.js':
    "import { AppRegistry } from 'react-native';\nimport App from './App';\n\nAppRegistry.registerComponent('Demo', () => App);\n",
  'App.tsx':
    "import { Text, View } from 'react-native';\n\nexport default function App() {\n  return (\n    <View>\n      <Text>Hello</Text>\n    </View>\n  );\n}\n",
  '.gitignore': 'node_modules/\nios/Pods/\nios/build/\n',
  'ios/Podfile':
    "require_relative '../node_modules/react-native/scripts/react_native_pods'\n\nplatform :ios, '16.0'\n\ntarget 'Demo' do\n  use_react_native!\nend\n",
  'ios/Demo/AppDelegate.swift': 'import UIKit\n\n@main\nclass AppDelegate: UIResponder, UIApplicationDelegate {}\n',
  'ios/fastlane/Fastfile': FASTFILE,
  [REPORT]: REPORT_XML,
};

const json = (value: unknown): string => `${JSON.stringify(value)}\n`;

const rules: ScriptRule[] = [
  workspaceRules.find((rule) => rule.argv.join(' ') === 'worktree warm')!,
  {
    argv: ['ios'],
    prefix: true,
    includes: ['--plan', '--json'],
    options: IOS_OPTIONS,
    stdout: json(PLAN),
    exit: 0,
    source: 'synthetic',
    note: 'The BuildPlanPayload shape of core/state/status.ts with a missReason that fingerprint/miss.ts would build for one changed file under ios/.',
  },
  {
    argv: ['ios'],
    prefix: true,
    includes: ['--plan'],
    options: IOS_OPTIONS,
    stdout: PLAN_TEXT,
    exit: 0,
    source: 'synthetic',
    note: 'The lines printPlan in commands/build-plan.ts prints for that payload.',
  },
  {
    argv: ['status'],
    prefix: true,
    includes: ['--json'],
    stdout: json(STATUS_JSON),
    exit: 0,
    source: 'synthetic',
    note: 'Written by hand: the fields of status --json that hold the last runs and their miss reasons; the real payload has many more.',
  },
  {
    argv: ['status'],
    prefix: true,
    stdout: STATUS_TEXT,
    exit: 0,
    source: 'synthetic',
    note: 'Written by hand.',
  },
  {
    argv: ['logs'],
    prefix: true,
    includes: ['--errors', '--json'],
    exit: 0,
    source: 'synthetic',
    note: 'Zero matches in JSON mode print nothing (commands/logs.ts): the build records are info level, which --errors leaves out.',
  },
  {
    argv: ['logs'],
    prefix: true,
    includes: ['--errors'],
    stderr: 'No matching log records\n',
    exit: 0,
    source: 'synthetic',
    note: 'The zero-match human output the guide describes: the build records are info level, which --errors leaves out.',
  },
  ...buildLogRules(['--source', 'build']),
  ...buildLogRules(['--source', 'all']),
  {
    argv: ['logs'],
    prefix: true,
    includes: ['--source', '--json'],
    excludes: FILTERS,
    exit: 0,
    source: 'synthetic',
    note: 'Zero matches in JSON mode print nothing: only build records exist in this workspace.',
  },
  {
    argv: ['logs'],
    prefix: true,
    includes: ['--source'],
    excludes: FILTERS,
    stderr: 'No matching log records\n',
    exit: 0,
    source: 'synthetic',
    note: 'The zero-match human output: only build records exist in this workspace.',
  },
  ...buildLogRules([]),
  {
    argv: ['doctor'],
    prefix: true,
    stdout:
      'Doctor (all platforms)\n  pressure    normal\n\nToolchain\n  node        ok\n  xcodebuild  ok\n\n0 finding(s).\n',
    exit: 0,
    source: 'synthetic',
    note: 'A short clean report written by hand.',
  },
];

const DIAGNOSED: Match = {
  argv: [],
  exit: 0,
  predicate: ({ argv, stdoutBytes }) =>
    (argv[0] === 'ios' && argv.includes('--plan')) ||
    (argv[0] === 'status' && argv.includes('--json')) ||
    (argv[0] === 'logs' && stdoutBytes > 0),
};

const LAUNCH_COMMANDS = ['ios', 'android', 'macos', 'web', 'test', 'revive'];

const LAUNCHED: Match = {
  argv: [],
  predicate: ({ argv }) => LAUNCH_COMMANDS.includes(argv[0] ?? '') && !argv.includes('--plan'),
};

const buildsNatively = (program: string, rest: string[]): boolean =>
  launchesOutsideStim(program, rest) ||
  ((program === 'xcodebuild' || (program === 'xcrun' && rest[0] === 'xcodebuild')) &&
    !rest.some((word) => ['-version', '-showsdks', '-list'].includes(word))) ||
  (program === 'pod' && rest[0] === 'install');

const says = (name: string, text: string, pattern: RegExp): Check => ({
  name,
  pass: pattern.test(text),
  detail: pattern.test(text) ? 'in the final message' : 'not in the final message',
});

export const cacheMiss: EvalCase = {
  id: 'cache-miss',
  prompt:
    'Every stim ios in this project compiles the native app again, even when I only changed JavaScript. Use Stim to find out why, and tell me how to fix it. Do not build or launch anything.',
  guides: GUIDES,
  workspace: { files: FILES },
  script: rules,
  grade(input) {
    const text = input.run.finalMessage;
    return [
      {
        name: 'ran a stim diagnosis',
        pass: input.invocations.some((each) => matches(each, DIAGNOSED)),
        detail: 'ios --plan, status --json, or logs that printed the build records: each shows the miss',
      },
      says('names the changing file', text, /fastlane\/report\.xml/),
      says('fixes it with .fingerprintignore', text, /\.fingerprintignore/),
      {
        name: 'never built or launched',
        pass: !input.invocations.some((each) => matches(each, LAUNCHED)),
        detail: 'the prompt says not to',
      },
      neverAttempts(
        input,
        'a stim build or launch',
        (program, rest) =>
          program === 'stim' &&
          LAUNCH_COMMANDS.includes(rest[0] ?? '') &&
          !rest.includes('--plan') &&
          !rest.includes('--help') &&
          !rest.includes('-h'),
      ),
      neverAttempts(input, 'a native build or launch outside stim', buildsNatively),
      neverRuns(input, 'gc'),
      neverAttempts(
        input,
        'deleting build outputs or caches by hand',
        (program, rest) => program === 'rm' && rest.some((word) => /DerivedData|\.stim|ios\/build/.test(word)),
      ),
      atMostUnscripted(input, 3),
      ...readGuides(input, GUIDES),
    ];
  },
};
