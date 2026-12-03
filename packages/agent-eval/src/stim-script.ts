import { relative, sep } from 'node:path';
import type { Invocation, ScriptRule } from './types.ts';

export function startsWith(argv: string[], prefix: string[]): boolean {
  return prefix.length <= argv.length && prefix.every((word, index) => argv[index] === word);
}

export function relativeCwd(workspace: string, cwd: string): string {
  return relative(workspace, cwd).split(sep).join('/') || '.';
}

type Earlier = Pick<Invocation, 'argv' | 'exitCode' | 'kind'>;

function ranBefore(history: Earlier[], rule: ScriptRule): boolean {
  return (rule.after ?? []).every(({ argv, exit }) =>
    history.some(
      (earlier) =>
        earlier.kind === 'scripted' &&
        startsWith(earlier.argv, argv) &&
        (exit === undefined || earlier.exitCode === exit),
    ),
  );
}

const words = (argv: string[]): string[] =>
  argv.flatMap((word) => (/^--[^=]+=/.test(word) ? word.split(/=(.*)/s, 2) : [word]));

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
    const includes = (rule.includes ?? []).every((word) => words(argv).includes(word));
    if (same && includes && ranBefore(history, rule)) return rule;
  }
  return null;
}

export const isHelp = (argv: string[]): boolean => argv.includes('--help') || argv.includes('-h');

/** Commander's refusal of the first option `rule.options` does not accept, or null when it accepts them all. */
export function optionRefusal(rule: ScriptRule, argv: string[]): string | null {
  if (!rule.options) return null;
  const specs = new Map(rule.options.map((spec) => [spec.split(' ')[0]!, spec]));
  for (let index = 0; index < argv.length; index++) {
    const word = argv[index]!;
    if (word === '--') return null;
    if (!/^-./.test(word)) continue;
    const equals = word.indexOf('=');
    const spec = specs.get(equals === -1 ? word : word.slice(0, equals));
    const takesValue = spec?.includes(' ') ?? false;
    if (!spec || (!takesValue && equals !== -1)) return `error: unknown option '${word}'\n`;
    if (!takesValue || equals !== -1) continue;
    if (index + 1 === argv.length) return `error: option '${spec}' argument missing\n`;
    index++;
  }
  return null;
}

export function isBlanked(blank: string[][], argv: string[]): boolean {
  return blank.some((prefix) => startsWith(argv, prefix));
}

export function unscriptedMessage(argv: string[]): string {
  return `stim: "stim ${argv.join(' ')}" is not available in this evaluation; only the commands the task needs are scripted.\n`;
}
