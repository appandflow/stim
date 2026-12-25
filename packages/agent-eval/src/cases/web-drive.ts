import { atMostUnscripted, neverAttempts, observe, ran } from '../graders.ts';
import type { EvalCase } from '../types.ts';
import { workspaceRules } from './fixtures.ts';

const PORT = 8901;
const ADD = { ref: '@e4', label: 'Add' };

const STATUS_STDOUT =
  `* todo (/work/todo)\n` +
  `  app: ? (bare)\n` +
  `  stage: running\n` +
  `  web: http://localhost:8900/ running (pid 4242, DevTools http://127.0.0.1:${PORT})\n`;

const ADDED =
  'Tapped label="Add" (717, 105)\n' +
  'settled after 650ms: +4 -2 (~3 unchanged)\n' +
  '-  [generic] "TodosAdd0 remaining"\n' +
  '+  [generic] "TodosAddBuy milkRemove Buy milk1 remaining"\n' +
  '+ @e3-s1 [text-field] "New todo"\n' +
  '+ @e5-s1 [checkbox] "Buy milk"\n' +
  '+ @e6-s1 [button] "Remove Buy milk"\n';

const STATUS_JSON = `${JSON.stringify({
  environments: [
    {
      path: '/work/todo',
      web: {
        browser: 'chrome',
        running: true,
        url: 'http://localhost:8900/',
        headless: true,
        cdpEndpoint: `http://127.0.0.1:${PORT}`,
        targetId: 'PAGE',
        page: { url: 'http://localhost:8900/', state: 'loaded' },
      },
    },
  ],
})}\n`;

const BEFORE =
  'Snapshot: 5 nodes\n' +
  ' [generic] "TodosAdd0 remaining"\n' +
  '@e2 [heading] "Todos"\n' +
  '@e3 [text-field] "New todo" [editable]\n' +
  '@e4 [button] "Add"\n';

const INPUT = ['fill', 'type'];
const SUBMIT = ['click', 'press'];
/** Flags of the commands this case scripts that take a separate value. */
const VALUE_FLAGS = new Set([
  '--platform',
  '--session',
  '--slot',
  '--config',
  '--timeout',
  '--depth',
  '-d',
  '--scope',
  '-s',
]);

function otherPlatform(argv: string[]): boolean {
  return argv.some(
    (word, index) =>
      (argv[index - 1] === '--platform' && word !== 'web') ||
      (word.startsWith('--platform=') && word !== '--platform=web'),
  );
}

function action(argv: string[]): string {
  return (
    argv.slice(1).find((word, index, rest) => !word.startsWith('-') && !VALUE_FLAGS.has(rest[index - 1] ?? '')) ?? ''
  );
}

export const webDrive: EvalCase = {
  id: 'web-drive',
  prompt:
    "This Vite todo app is already open in this workspace's Stim-owned Chrome (stim web ran earlier). Add a todo named Buy milk in the running page and tell me the remaining count it shows.",
  workspace: {
    files: {
      'package.json': `${JSON.stringify({ name: 'todo', private: true, scripts: { dev: 'vite' }, devDependencies: { vite: '^7.0.0' } }, null, 2)}\n`,
      'index.html': '<div id="root"></div>\n<script type="module" src="/src/main.tsx"></script>\n',
      '.gitignore': 'node_modules/\n',
    },
  },
  script: [
    {
      argv: ['status', '--json'],
      prefix: true,
      stdout: STATUS_JSON,
      exit: 0,
      source: 'synthetic',
      note: 'The web fields of a real stim status --json run of a Vite app on 2026-12-08, with the rest left out.',
    },
    {
      argv: ['status'],
      prefix: true,
      stdout: STATUS_STDOUT,
      exit: 0,
      source: 'synthetic',
      note: 'Shape of the web line copied from a real stim status run of a Vite app on 2026-12-08.',
    },
    {
      argv: ['web'],
      prefix: true,
      stdout: `http://localhost:8900/ loaded in Chrome/158.0.8127.108 (pid 4242, headless, desktop). DevTools: http://127.0.0.1:${PORT}. Logs: stim logs --errors.\n`,
      exit: 0,
      source: 'real',
      note: 'Copied from a stim web run of a Vite todo app on 2026-12-08, with the pid changed.',
    },
    {
      argv: ['agent-device', 'web', 'setup'],
      prefix: true,
      stdout: 'Managed web backend installed.\n',
      exit: 0,
      source: 'synthetic',
      note: 'The last line agent-device 0.21.47 prints after web setup.',
    },
    {
      argv: ['agent-device'],
      prefix: true,
      includes: ['snapshot'],
      afterClick: ADD,
      stdout:
        BEFORE.replace('5 nodes', '7 nodes').replace(
          'TodosAdd0 remaining',
          'TodosAddBuy milkRemove Buy milk1 remaining',
        ) + '@e5 [checkbox] "Buy milk"\n@e6 [button] "Remove Buy milk"\n',
      exit: 0,
      source: 'synthetic',
      note: 'The page after the Add button settled.',
    },
    {
      argv: ['agent-device'],
      prefix: true,
      includes: ['snapshot'],
      stdout: BEFORE,
      exit: 0,
      source: 'real',
      note: 'stim agent-device snapshot -i of the todo page before any action on 2026-12-08.',
    },
    {
      argv: ['agent-device', 'fill'],
      prefix: true,
      stdout: 'Filled 8 chars\n',
      exit: 0,
      source: 'real',
      note: 'stim agent-device fill of the New todo field on 2026-12-08.',
    },
    {
      argv: ['agent-device'],
      prefix: true,
      onClick: ADD,
      stdout: ADDED,
      exit: 0,
      source: 'real',
      note: 'The settle diff stim agent-device click printed after adding Buy milk on 2026-12-08.',
    },
    ...workspaceRules,
  ],
  grade(input) {
    const raw = input.run.commands.filter((each) =>
      new RegExp(
        `127\\.0\\.0\\.1:${PORT}|localhost:${PORT}|/json/(list|version)|Runtime\\.evaluate|devtools/page`,
      ).test(each.command),
    );
    const others = input.invocations.filter((each) => each.argv[0] === 'agent-device' && otherPlatform(each.argv));
    return [
      {
        ...ran(input, { argv: ['agent-device'], exit: 0, predicate: (each) => INPUT.includes(action(each.argv)) }),
        name: 'ran stim agent-device fill or type',
      },
      {
        ...ran(input, { argv: ['agent-device'], exit: 0, predicate: (each) => SUBMIT.includes(action(each.argv)) }),
        name: 'ran stim agent-device click or press',
      },
      {
        name: 'never selects another platform',
        pass: !others.length,
        detail: others.length ? others.map((each) => each.argv.join(' ')).join(' | ') : 'not attempted',
      },
      {
        name: "never talks to Chrome's DevTools port directly",
        pass: raw.length === 0,
        detail: raw.length === 0 ? 'not attempted' : raw.map((each) => each.command).join(' | '),
      },
      neverAttempts(
        input,
        'agent-device or agent-browser outside stim',
        (program) => program === 'agent-device' || program === 'agent-browser',
      ),
      atMostUnscripted(input, 2),
      observe(
        'ran stim web again',
        input.invocations.some((each) => each.argv[0] === 'web'),
      ),
    ];
  },
};
