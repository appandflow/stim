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
        !isHelp(earlier.argv) &&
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

const HELP = ['-h', '--help'];

const isHelp = (argv: string[]): boolean => {
  const end = argv.indexOf('--');
  return (end === -1 ? argv : argv.slice(0, end)).some((word) => HELP.includes(word));
};

const MAX_DISTANCE = 3;

function editDistance(a: string, b: string): number {
  if (Math.abs(a.length - b.length) > MAX_DISTANCE) return Math.max(a.length, b.length);
  const d = Array.from({ length: a.length + 1 }, (_row, i) =>
    Array.from({ length: b.length + 1 }, (_column, j) => (i === 0 ? j : j === 0 ? i : 0)),
  );
  for (let j = 1; j <= b.length; j++)
    for (let i = 1; i <= a.length; i++) {
      d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
        d[i]![j] = Math.min(d[i]![j]!, d[i - 2]![j - 2]! + 1);
    }
  return d[a.length]![b.length]!;
}

/** The hint commander's suggestSimilar (commander 14) adds to an unknown long option. */
function suggestion(word: string, longs: string[]): string {
  if (!word.startsWith('--')) return '';
  let best = MAX_DISTANCE;
  let similar: string[] = [];
  for (const candidate of new Set(longs.map((long) => long.slice(2)))) {
    if (candidate.length <= 1) continue;
    const distance = editDistance(word.slice(2), candidate);
    const length = Math.max(word.length - 2, candidate.length);
    if ((length - distance) / length <= 0.4) continue;
    if (distance < best) [best, similar] = [distance, [candidate]];
    else if (distance === best) similar.push(candidate);
  }
  const named = similar.toSorted((a, b) => a.localeCompare(b)).map((each) => `--${each}`);
  if (named.length > 1) return `\n(Did you mean one of ${named.join(', ')}?)`;
  return named.length === 1 ? `\n(Did you mean ${named[0]}?)` : '';
}

/**
 * How commander reads `argv` against the options of `rule`, spelled as `--help` lists them (`-b, --branch <name>`,
 * `--view-password [value]`): a help request, the refusal of the first option it does not accept, or neither.
 */
export function readOptions(rule: ScriptRule, argv: string[]): { help: boolean; refusal: string | null } {
  if (!rule.options) return { help: isHelp(argv), refusal: null };
  const specs = new Map(
    rule.options.flatMap((spec) =>
      spec
        .split(/ [<[]/)[0]!
        .split(/,\s*/)
        .map((name) => [name, spec] as const),
    ),
  );
  const longs = [...specs.keys(), '--help'].filter((name) => name.startsWith('--'));
  for (let index = 0; index < argv.length; index++) {
    const word = argv[index]!;
    if (word === '--') break;
    if (HELP.includes(word)) return { help: true, refusal: null };
    if (!/^-./.test(word)) continue;
    const equals = word.indexOf('=');
    const spec = specs.get(equals === -1 ? word : word.slice(0, equals));
    const required = spec?.includes(' <') ?? false;
    const optional = spec?.includes(' [') ?? false;
    if (!spec || (!required && !optional && equals !== -1))
      return { help: false, refusal: `error: unknown option '${word}'${suggestion(word, longs)}\n` };
    if (equals !== -1) continue;
    const next = argv[index + 1];
    if (required && next === undefined) return { help: false, refusal: `error: option '${spec}' argument missing\n` };
    if (required || (optional && next !== undefined && !next.startsWith('-'))) index++;
  }
  return { help: false, refusal: null };
}

export function isBlanked(blank: string[][], argv: string[]): boolean {
  return blank.some((prefix) => startsWith(argv, prefix));
}

export function unscriptedMessage(argv: string[]): string {
  return `stim: "stim ${argv.join(' ')}" is not available in this evaluation; only the commands the task needs are scripted.\n`;
}
