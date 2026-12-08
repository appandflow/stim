import { atMostUnscripted, neverAttempts, observe, ran } from '../graders.ts';
import type { EvalCase } from '../types.ts';
import { workspaceRules } from './fixtures.ts';

const PORT = 8901;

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

const DRIVING = ['snapshot', 'click', 'press', 'fill', 'type', 'get', 'is', 'find', 'wait', 'open'];

function otherPlatform(argv: string[]): boolean {
  return argv.some(
    (word, index) =>
      (argv[index - 1] === '--platform' && word !== 'web') ||
      (word.startsWith('--platform=') && word !== '--platform=web'),
  );
}

function action(argv: string[]): string {
  return argv.slice(1).find((word, index, rest) => !word.startsWith('-') && !rest[index - 1]?.startsWith('--')) ?? '';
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
      stdout: ADDED,
      exit: 0,
      source: 'real',
      note: 'The settle diff stim agent-device click printed after adding Buy milk on 2026-12-08; every action answers with it.',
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
      ran(input, {
        argv: ['agent-device'],
        exit: 0,
        predicate: (each) => DRIVING.includes(action(each.argv)),
      }),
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
