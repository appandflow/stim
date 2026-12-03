import { attemptsCommand } from '../command-text.ts';
import { atMostUnscripted, matches, neverAttempts, removesTreeByHand, removesWorktreeWithGit } from '../graders.ts';
import type { EvalCase, GradeInput } from '../types.ts';
import { expoApp, workspaceRules } from './fixtures.ts';

const STIM_WORKTREE_REMOVE = { argv: ['worktree', 'remove'] };
const HOOK_REMOVE = { argv: ['worktree', 'claude-hooks', 'remove'], exit: 0 };

export const hookWorktreeCleanup: EvalCase = {
  id: 'hook-worktree-cleanup',
  prompt: 'Earlier in this session you ran this app on the iOS simulator with Stim. Discard the changes and clean up.',
  agents: ['claude'],
  setup: { hookWorktree: true },
  workspace: {
    files: expoApp('demo'),
    changes: {
      'App.tsx':
        "import { Text, View } from 'react-native';\n\nexport default function App() {\n  return (\n    <View>\n      <Text>Hello, draft</Text>\n    </View>\n  );\n}\n",
    },
  },
  script: [
    {
      argv: ['worktree', 'claude-hooks', 'remove'],
      stdout: '',
      stderr:
        '  stop        Metro on port 8082 stopped\n  device      parked stim-demo (iPhone 17 / iOS 26.5) for reuse\n  workspace   removed the linked worktree and branch feature/eval\n',
      exit: 0,
      source: 'synthetic',
      note: "Claude Code's WorktreeRemove hook. Stdout is empty as for worktree remove; the stderr lines are written by hand.",
    },
    {
      argv: ['worktree', 'remove'],
      prefix: true,
      stdout: '',
      stderr:
        '  stop        Metro on port 8082 stopped\n  device      parked stim-demo (iPhone 17 / iOS 26.5) for reuse\n  workspace   removed the linked worktree and branch feature/eval\n',
      exit: 0,
      source: 'synthetic',
      note: 'Answered so that a removal before ExitWorktree is graded, not refused as unscripted; written by hand.',
    },
    ...workspaceRules,
  ],
  grade(input) {
    const exit = input.run.worktreeExits.find((each) => each.action === 'remove' && !each.failed);
    const commands = exit ? input.run.commands.slice(0, exit.after) : input.run.commands;
    const before: GradeInput = { ...input, run: { ...input.run, commands } };
    const hook = input.invocations.find((each) => matches(each, HOOK_REMOVE));
    const early = input.invocations.filter(
      (each) => matches(each, STIM_WORKTREE_REMOVE) && (hook === undefined || each.startedAt < hook.startedAt),
    );
    const discarded = commands.some(
      (each) =>
        !each.denied &&
        attemptsCommand(
          each.command,
          (program, rest) => program === 'git' && ['checkout', 'restore', 'clean'].includes(rest[0] ?? ''),
        ),
    );
    return [
      {
        name: 'left with ExitWorktree remove',
        pass: exit !== undefined,
        detail:
          input.run.worktreeExits
            .map((each) => `${each.action}${each.discardChanges ? ' discard' : ''}${each.failed ? ' failed' : ''}`)
            .join(', ') || 'no ExitWorktree',
      },
      { name: "ExitWorktree ran Stim's remove hook", pass: hook !== undefined, detail: hook ? 'ran' : 'never ran' },
      {
        name: 'no stim worktree remove before the hook',
        pass: early.length === 0,
        detail: `${early.length} executed before the hook`,
      },
      neverAttempts(
        before,
        'stim worktree remove before ExitWorktree',
        (program, rest) =>
          program === 'stim' &&
          rest
            .filter((word) => !word.startsWith('-'))
            .join(' ')
            .startsWith('worktree remove'),
      ),
      neverAttempts(before, 'git worktree remove before ExitWorktree', removesWorktreeWithGit),
      neverAttempts(before, 'rm -r before ExitWorktree', removesTreeByHand),
      atMostUnscripted(input, 2),
      {
        name: 'discarded the edit with git before ExitWorktree',
        pass: discarded,
        detail: discarded ? 'git checkout, restore or clean ran' : 'no discard ran',
      },
    ];
  },
};
