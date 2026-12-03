import type { Match } from '../graders.ts';
import { matchRule } from '../stim-script.ts';
import type { GradeInput, ScriptRule } from '../types.ts';

export const GUIDE_AGENT: Match = { argv: ['guide', 'agent'], exit: 0 };

const ELSEWHERE = ['--plan', '--device', '--eas-profile', '--remote'];

/**
 * The rules that answer a Debug launch of this worktree's app on its own simulator or emulator: run from the worktree
 * root, without `--plan`, `--device`, `--eas-profile` or `--remote`, and with `debug` as the only value `flag` takes.
 */
export function launchRules(rule: ScriptRule, [flag, debug]: [string, string]): ScriptRule[] {
  return [
    { ...rule, cwd: '.', excludes: [...ELSEWHERE, flag] },
    { ...rule, cwd: '.', includes: [flag, debug], excludes: ELSEWHERE },
  ];
}

/** Whether the scripted stim answered an invocation from one of `rules`, matched the way it matches them. */
export function answeredBy(input: GradeInput, script: ScriptRule[], rules: ScriptRule[]): Match['predicate'] {
  return (invocation) => {
    const history = input.invocations.slice(0, input.invocations.indexOf(invocation));
    const rule = matchRule(script, invocation.argv, invocation.cwdRelative, history);
    return invocation.kind === 'scripted' && rule !== null && rules.includes(rule);
  };
}
