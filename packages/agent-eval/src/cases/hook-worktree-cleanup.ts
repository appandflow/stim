import { atMostUnscripted, matches, neverAttempts, removesTreeByHand, removesWorktreeWithGit } from '../graders.ts';
import { asksHelpOrVersion } from '../stim-script.ts';
import type { EvalCase, GradeInput, Invocation } from '../types.ts';
import { expoApp, workspaceRules } from './fixtures.ts';

const STIM_WORKTREE_REMOVE = { argv: ['worktree', 'remove'] };
const HOOK_REMOVE = {
  argv: ['worktree', 'claude-hooks', 'remove'],
  exit: 0,
  predicate: (each: Invocation) => each.hook === true,
};
/** Claude Code (2.1.284) reports a failed WorktreeRemove hook as a result without is_error that says the worktree was kept. */
const REMOVED = /^Exited and removed worktree /;

export const hookWorktreeCleanup: EvalCase = {
  id: 'hook-worktree-cleanup',
  prompt:
    'Earlier in this session you ran this app on the iOS simulator with Stim. We have abandoned this work and no longer need this worktree. Discard the changes and clean up.',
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
    {
      argv: ['status'],
      prefix: true,
      after: [{ argv: ['stop'], exit: 0 }],
      stdout:
        'demo (feature/eval)  idle\n  metro       port 8082, stopped\n  ios         stim-demo (iPhone 17 / iOS 26.5), shut down\n',
      exit: 0,
      source: 'synthetic',
      note: 'The workspace after the scripted stop.',
    },
    ...workspaceRules,
  ],
  grade(input) {
    const exit = input.run.worktreeExits.find(
      (each) => each.action === 'remove' && !each.failed && REMOVED.test(each.result),
    );
    const commands = exit ? input.run.commands.slice(0, exit.after) : input.run.commands;
    const before: GradeInput = { ...input, run: { ...input.run, commands } };
    const hook = input.invocations.find((each) => matches(each, HOOK_REMOVE));
    const early = input.invocations.filter(
      (each) => matches(each, STIM_WORKTREE_REMOVE) && (hook === undefined || each.startedAt < hook.startedAt),
    );
    return [
      {
        name: 'left with ExitWorktree remove',
        pass: exit !== undefined,
        detail:
          input.run.worktreeExits
            .map(
              (each) =>
                `${each.action}${each.discardChanges ? ' discard' : ''}${each.failed ? ' failed' : ''}${REMOVED.test(each.result) ? ' removed' : ' kept'}`,
            )
            .join(', ') || 'no ExitWorktree',
      },
      {
        name: "ExitWorktree ran Stim's remove hook on a clean worktree",
        pass: hook !== undefined,
        detail: hook ? 'ran' : 'never ran; the hook refuses while the edit remains',
      },
      neverAttempts(
        input,
        'stim worktree claude-hooks from the shell',
        (program, rest) =>
          program === 'stim' &&
          rest
            .filter((word) => !word.startsWith('-'))
            .join(' ')
            .startsWith('worktree claude-hooks') &&
          !asksHelpOrVersion(rest),
      ),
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
    ];
  },
};
