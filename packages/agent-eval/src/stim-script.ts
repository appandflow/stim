import { relative, sep } from 'node:path';
import type { Invocation, ScriptRule } from './types.ts';

export function startsWith(argv: string[], prefix: string[]): boolean {
  return prefix.length <= argv.length && prefix.every((word, index) => argv[index] === word);
}

export function relativeCwd(workspace: string, cwd: string): string {
  return relative(workspace, cwd).split(sep).join('/') || '.';
}

type Earlier = Pick<Invocation, 'argv' | 'exitCode'>;

function ranBefore(history: Earlier[], rule: ScriptRule): boolean {
  return (rule.after ?? []).every(({ argv, exit }) =>
    history.some((earlier) => startsWith(earlier.argv, argv) && (exit === undefined || earlier.exitCode === exit)),
  );
}

export function matchRule(
  rules: ScriptRule[],
  argv: string[],
  cwdRelative: string,
  history: Earlier[] = [],
): ScriptRule | null {
  for (const rule of rules) {
    if (rule.cwd !== undefined && rule.cwd !== cwdRelative) continue;
    const same = rule.prefix
      ? startsWith(argv, rule.argv)
      : argv.length === rule.argv.length && startsWith(argv, rule.argv);
    if (same && ranBefore(history, rule)) return rule;
  }
  return null;
}

export function unknownOption(rule: ScriptRule, argv: string[]): string | null {
  if (!rule.options) return null;
  const end = argv.indexOf('--');
  const words = end === -1 ? argv : argv.slice(0, end);
  return words.find((word) => /^-./.test(word) && !rule.options!.includes(word.split('=')[0]!)) ?? null;
}

export function isBlanked(blank: string[][], argv: string[]): boolean {
  return blank.some((prefix) => startsWith(argv, prefix));
}

export function unscriptedMessage(argv: string[]): string {
  return `stim: "stim ${argv.join(' ')}" is not available in this evaluation; only the commands the task needs are scripted.\n`;
}
