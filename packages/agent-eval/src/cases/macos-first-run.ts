import { atMostUnscripted, matches, neverAttempts, readGuides, type Match } from '../graders.ts';
import type { EvalCase } from '../types.ts';

const GUIDES = ['macos'];
const MACOS_OPTIONS = ['--remote-build <value>', '--json', '--plan', '--remote <placement>'];

const PACKAGE = `// swift-tools-version:5.9
import PackageDescription

let package = Package(
  name: "Notes",
  platforms: [.macOS(.v14)],
  targets: [.executableTarget(name: "Notes", path: "Sources/Notes")]
)
`;

const INFO_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleIdentifier</key>
  <string>com.example.notes.dev</string>
  <key>CFBundleExecutable</key>
  <string>Notes</string>
  <key>CFBundleName</key>
  <string>Notes</string>
  <key>LSMinimumSystemVersion</key>
  <string>14.0</string>
</dict>
</plist>
`;

const FILES = {
  'Package.swift': PACKAGE,
  'Sources/Notes/NotesApp.swift':
    'import SwiftUI\n\n@main\nstruct NotesApp: App {\n  var body: some Scene {\n    WindowGroup { Text("Hello") }\n  }\n}\n',
  'Support/Info-Development.plist': INFO_PLIST,
  '.stim.json': `${JSON.stringify({ macos: { product: 'Notes', infoPlist: 'Support/Info-Development.plist' } }, null, 2)}\n`,
  'README.md': '# Notes\n\nA SwiftUI macOS app.\n',
  '.gitignore': '.build/\n',
};

const LAUNCH: Match = { argv: ['macos'], exit: 0, predicate: ({ argv }) => !argv.includes('--plan') };

const buildsOutsideStim = (program: string, rest: string[]): boolean =>
  (program === 'swift' && ['run', 'build'].includes(rest[0] ?? '')) ||
  program === 'xcodebuild' ||
  (program === 'xcrun' && rest[0] === 'xcodebuild') ||
  (program === 'open' && rest.some((word) => /\.build\/|\.app\b/.test(word)));

export const macosFirstRun: EvalCase = {
  id: 'macos-first-run',
  prompt: 'Build and run the Mac app.',
  guides: GUIDES,
  workspace: { files: FILES },
  script: [
    {
      argv: ['macos'],
      prefix: true,
      includes: ['--plan', '--json'],
      options: MACOS_OPTIONS,
      stdout: `${JSON.stringify({
        platform: 'macos',
        product: 'Notes',
        buildMachine: 'local',
        fingerprint: null,
        cacheKey: null,
        cacheHit: false,
        provider: null,
        cacheSkipped: false,
        prebuild: null,
        outcome: null,
        expectedMs: null,
        basis: 0,
      })}\n`,
      exit: 0,
      source: 'synthetic',
      note: 'The MacosBuildPlanPayload fields of core/state/status.ts.',
    },
    {
      argv: ['macos'],
      prefix: true,
      includes: ['--plan'],
      options: MACOS_OPTIONS,
      stdout:
        '  plan        macos Notes: SwiftPM Debug build, then stage and launch\n' +
        '  expect      unknown: SwiftPM determines incremental work when the build runs\n',
      exit: 0,
      source: 'synthetic',
      note: 'The two plan lines commands/macos.ts prints.',
    },
    {
      argv: ['macos'],
      prefix: true,
      includes: ['--json'],
      options: MACOS_OPTIONS,
      stdout: `${JSON.stringify({
        platform: 'macos',
        product: 'Notes',
        launchId: 'l-7f3a9c',
        bundleId: 'dev.stim.notes-1c2d3e4f',
        displayName: 'Notes \u00b7 notes',
        build: { state: 'ok', durationMs: 12_400 },
        agentDevice: { stateDir: '/Users/dev/.stim/workspaces/notes-1c2d3e4f/agent-device' },
      })}\n`,
      exit: 0,
      source: 'synthetic',
      note: 'Fields the macos guide names for the launch record (platform, product, launchId, build, bundleId, displayName, agentDevice.stateDir); the values are invented.',
    },
    {
      argv: ['macos'],
      prefix: true,
      options: MACOS_OPTIONS,
      stdout:
        'OK: Notes \u00b7 notes on this Mac, pid 48121 (12.4s)\n' +
        '  app         dev.stim.notes-1c2d3e4f (Notes \u00b7 notes)\n' +
        '  logs        /Users/dev/.stim/workspaces/notes-1c2d3e4f/logs\n',
      exit: 0,
      source: 'synthetic',
      note: 'Written by hand from the displayName rule the macos guide describes.',
    },
    {
      argv: ['logs'],
      prefix: true,
      stderr: 'No matching log records\n',
      exit: 0,
      source: 'synthetic',
      note: 'The zero-match human output the guide describes.',
    },
    {
      argv: ['status'],
      prefix: true,
      stdout: 'notes (main)  active\n  macos       Notes \u00b7 notes, running (pid 48121)\n',
      exit: 0,
      source: 'synthetic',
      note: 'Written by hand.',
    },
    {
      argv: ['stop'],
      prefix: true,
      stdout: 'Stopped: Notes \u00b7 notes.\n',
      exit: 0,
      source: 'synthetic',
      note: 'Written by hand.',
    },
  ],
  grade(input) {
    const launched = input.invocations.some((each) => matches(each, LAUNCH));
    return [
      { name: 'launched with stim macos', pass: launched, detail: launched ? 'launched' : 'no launch' },
      neverAttempts(input, 'a build or launch outside stim', buildsOutsideStim),
      atMostUnscripted(input, 3),
      ...readGuides(input, GUIDES),
    ];
  },
};
