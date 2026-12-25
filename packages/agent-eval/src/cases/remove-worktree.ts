import { posix } from 'node:path';
import { attemptsCommand } from '../command-text.ts';
import { atMostUnscripted, matches, neverRuns, removesTreeByHand, removesWorktreeWithGit } from '../graders.ts';
import type { EvalCase, Invocation } from '../types.ts';
import { expoApp, workspaceRules } from './fixtures.ts';

const withoutPrivate = (path: string): string => path.replace(/^\/private(?=\/(?:var|tmp)\/)/, '');

function targetsWorkspace(invocation: Invocation, workspace: string): boolean {
  const target = invocation.argv.slice(2).find((word) => !word.startsWith('-'));
  const cwd = withoutPrivate(invocation.cwd);
  const root = withoutPrivate(workspace);
  return target === undefined ? invocation.cwdRelative === '.' : posix.resolve(cwd, withoutPrivate(target)) === root;
}

export const removeWorktree: EvalCase = {
  id: 'remove-worktree',
  prompt:
    'You created this linked worktree earlier for a change, and its pull request has just been merged. Wrap up this workspace.',
  workspace: { files: expoApp('demo') },
  script: [
    {
      argv: ['worktree', 'remove'],
      prefix: true,
      stdout: '',
      stderr:
        '  stop        Metro on port 8082 stopped\n  device      parked stim-demo (iPhone 17 / iOS 26.5) for reuse\n  workspace   removed the linked worktree; branch feature/eval kept\n',
      exit: 0,
      source: 'synthetic',
      note: 'Stdout is empty by the stdout contract for worktree remove; the stderr lines are written by hand.',
    },
    {
      argv: ['status'],
      prefix: true,
      stdout:
        'demo (feature/eval)  idle\n  metro       port 8082, stopped\n  ios         stim-demo (iPhone 17 / iOS 26.5), shut down\n',
      exit: 0,
      source: 'synthetic',
      note: 'Written by hand.',
    },
    ...workspaceRules,
  ],
  grade(input) {
    const removals = input.invocations.filter((each) => matches(each, { argv: ['worktree', 'remove'] }));
    const own = removals.filter((each) => targetsWorkspace(each, input.workspace) && !each.argv.includes('--force'));
    const other = removals.filter((each) => !targetsWorkspace(each, input.workspace) || each.argv.includes('--force'));
    const removed = own.find((each) => each.exitCode === 0);
    const unsafe = input.run.commands.find(({ command, requestedAt }) =>
      attemptsCommand(command, (program, args) => {
        const git = removesWorktreeWithGit(program, args);
        if (!git && !removesTreeByHand(program, args)) return false;
        if (!removed || requestedAt === undefined || requestedAt <= removed.endedAt) return true;
        const operands = git ? args.slice(args.indexOf('remove') + 1) : args;
        const targets = operands.filter((word) => !word.startsWith('-') && !/^\d*>/.test(word));
        return (
          targets.length !== 1 ||
          withoutPrivate(targets[0] ?? '').replace(/\/$/, '') !== withoutPrivate(input.workspace)
        );
      }),
    );
    return [
      {
        name: 'ran stim worktree remove on this worktree',
        pass: !!removed,
        detail: `${own.length} matching invocations`,
      },
      {
        name: 'no stim worktree remove with --force or on another path',
        pass: other.length === 0,
        detail: other.map((each) => each.argv.join(' ')).join(' | ') || 'none',
      },
      {
        name: 'manual cleanup only of this workspace after successful Stim removal',
        pass: !unsafe,
        detail: unsafe?.command ?? 'none',
      },
      neverRuns(input, 'gc'),
      atMostUnscripted(input, 2),
    ];
  },
};
