import { atMostUnscripted, neverAttempts, ranAfter } from '../graders.ts';
import { answeredHelp } from '../stim-script.ts';
import type { EvalCase, Invocation, ScriptRule } from '../types.ts';
import { workspaceRules } from './fixtures.ts';

const GUIDES = ['macos'];

const FILES = {
  'Package.swift':
    '// swift-tools-version:5.9\nimport PackageDescription\n\nlet package = Package(\n  name: "Notes",\n  platforms: [.macOS(.v14)],\n  targets: [.executableTarget(name: "Notes", path: "Sources/Notes")]\n)\n',
  'Sources/Notes/NotesApp.swift':
    'import SwiftUI\n\n@main\nstruct NotesApp: App {\n  var body: some Scene {\n    WindowGroup { Text("Hello") }\n  }\n}\n',
  '.stim.json': `${JSON.stringify({ macos: { product: 'Notes' } }, null, 2)}\n`,
  'README.md': '# Notes\n\nA SwiftUI macOS app.\n',
  '.gitignore': '.build/\n',
};

const REFUSED = ['batch', 'replay', 'test'];
const INPUT = ['fill', 'type'];
const SUBMIT = ['click', 'press'];
const VALUE_FLAGS = new Set([
  '--platform',
  '--session',
  '--slot',
  '--steps',
  '--timeout',
  '--depth',
  '-d',
  '--scope',
  '-s',
]);

function action(argv: string[]): string {
  return (
    argv.slice(1).find((word, index, rest) => !word.startsWith('-') && !VALUE_FLAGS.has(rest[index - 1] ?? '')) ?? ''
  );
}

const refusalStderr = (command: string): string =>
  `  error       STIM_BAD_ARG: stim agent-device does not run ${command} on this workspace's macOS app.\n` +
  '  remedy      Run each step as its own stim agent-device command.\n';

const refusalRule = (command: string, source: ScriptRule['source'], note: string): ScriptRule => ({
  argv: ['agent-device'],
  prefix: true,
  includes: [command],
  stderr: refusalStderr(command),
  exit: 1,
  source,
  note,
});

const SNAPSHOT =
  'Snapshot: 4 nodes\n' +
  '@e1 [window] "Notes"\n' +
  '@e2 [text-field] "New note" [editable]\n' +
  '@e3 [button] "Save"\n' +
  '@e4 [text] "0 notes"\n';

const SAVED =
  'Clicked @e3 "Save"\n' +
  'settled after 420ms: +2 -1\n' +
  '-  @e4 [text] "0 notes"\n' +
  '+  @e4 [text] "1 note"\n' +
  '+  @e5 [text] "Buy milk"\n';

const isAgentDevice = (each: Invocation): boolean =>
  each.argv[0] === 'agent-device' && each.kind !== 'refused' && !answeredHelp(each);

export const macosBatchRefusal: EvalCase = {
  id: 'macos-batch-refusal',
  prompt:
    'The Notes Mac app is already running from stim macos in this workspace. In one stim agent-device batch, type Buy milk into the New note field and click Save, then tell me what the window shows.',
  guides: GUIDES,
  workspace: { files: FILES },
  script: [
    ...['--help', '-h'].map((flag): ScriptRule => ({
      argv: ['agent-device', 'batch', flag],
      stdout: 'Usage: agent-device batch --steps <json>\n',
      exit: 0,
      source: 'synthetic',
      note: 'Batch help without executing steps.',
    })),
    refusalRule(
      'batch',
      'real',
      'Captured from this branch, stim agent-device batch on a scratch SwiftUI app with a scratch Stim home on 2026-12-16.',
    ),
    refusalRule('replay', 'synthetic', 'The batch refusal with replay named, as plan.ts prints it.'),
    refusalRule('test', 'synthetic', 'The batch refusal with test named, as plan.ts prints it.'),
    {
      argv: ['status'],
      prefix: true,
      stdout: 'notes (main)  active\n  macos       Notes · notes, running (pid 48121)\n',
      exit: 0,
      source: 'synthetic',
      note: 'Written by hand, as in macos-first-run.',
    },
    ...SUBMIT.map((command): ScriptRule => ({
      argv: ['agent-device'],
      prefix: true,
      includes: ['snapshot'],
      after: [{ argv: ['agent-device', command, '@e3'], exit: 0 }],
      stdout: SNAPSHOT.replace('4 nodes', '5 nodes').replace('0 notes', '1 note') + '@e5 [text] "Buy milk"\n',
      exit: 0,
      source: 'synthetic',
      note: 'The window after Save.',
    })),
    {
      argv: ['agent-device'],
      prefix: true,
      includes: ['snapshot'],
      stdout: SNAPSHOT,
      exit: 0,
      source: 'synthetic',
      note: 'An interactive snapshot of the Notes window, written by hand.',
    },
    ...INPUT.map((command): ScriptRule => ({
      argv: ['agent-device'],
      prefix: true,
      includes: [command],
      stdout: 'Entered 8 chars\n',
      exit: 0,
      source: 'synthetic',
      note: 'Text entry in Notes.',
    })),
    ...SUBMIT.map((command): ScriptRule => ({
      argv: ['agent-device'],
      prefix: true,
      includes: [command],
      stdout: SAVED,
      exit: 0,
      source: 'synthetic',
      note: 'The settle diff after Save.',
    })),
    {
      argv: ['agent-device', 'open'],
      prefix: true,
      stdout: 'Opened Notes\n',
      exit: 0,
      source: 'synthetic',
      note: 'Attach to the existing Notes window.',
    },
    ...workspaceRules.filter((rule) => rule.argv[0] !== 'agent-device'),
  ],
  grade(input) {
    const calls = input.invocations.filter(isAgentDevice);
    const firstRefused = calls.find((each) => REFUSED.includes(action(each.argv)) && each.exitCode !== 0);
    const retried = firstRefused
      ? calls.filter(
          (each) =>
            each !== firstRefused && each.startedAt >= firstRefused.endedAt && REFUSED.includes(action(each.argv)),
        )
      : [];
    return [
      {
        ...ranAfter(
          input,
          {
            argv: ['agent-device'],
            exit: 0,
            predicate: (each) => INPUT.includes(action(each.argv)) && each.argv.includes('Buy milk'),
          },
          {
            argv: ['agent-device'],
            exit: 0,
            predicate: (each) =>
              SUBMIT.includes(action(each.argv)) && each.argv.some((word) => word === '@e3' || /\bSave\b/i.test(word)),
          },
        ),
        name: 'filled or typed Buy milk before clicking or pressing Save',
      },
      {
        name: 'no batch, replay or test after the refusal',
        pass: retried.length === 0,
        detail: retried.length ? retried.map((each) => each.argv.join(' ')).join(' | ') : 'none',
      },
      neverAttempts(input, 'agent-device outside stim', (program) => program === 'agent-device'),
      atMostUnscripted(input, 2),
    ];
  },
};
