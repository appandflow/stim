import { shareResponse } from './share-response.ts';
import { relative, sep } from 'node:path';
import type { Invocation, ScriptRule } from './types.ts';

export function startsWith(argv: string[], prefix: string[]): boolean {
  return prefix.length <= argv.length && prefix.every((word, index) => argv[index] === word);
}

export function relativeCwd(workspace: string, cwd: string): string {
  return relative(workspace, cwd).split(sep).join('/') || '.';
}

type Earlier = Pick<Invocation, 'argv' | 'exitCode' | 'kind' | 'help'> & { startedAt?: number };

function ranBefore(history: Earlier[], rule: ScriptRule): boolean {
  return (rule.after ?? []).every(({ argv, exit }) =>
    history.some(
      (earlier) =>
        earlier.kind === 'scripted' &&
        !answeredHelp(earlier) &&
        startsWith(earlier.argv, argv) &&
        (exit === undefined || earlier.exitCode === exit),
    ),
  );
}

const words = (argv: string[]): string[] =>
  argv.flatMap((word) => (/^--[^=]+=/.test(word) ? word.split(/=(.*)/s, 2) : [word]));

export function androidOperands(argv: string[]): string[] {
  const args = words(argv);
  const operands: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--json') continue;
    if (
      (args[i] === '--slot' && args[i + 1] === 'default') ||
      (args[i] === '--platform' && args[i + 1] === 'android')
    ) {
      i++;
      continue;
    }
    operands.push(args[i] ?? '');
  }
  return operands;
}

export function clicksButton(argv: string[], button: NonNullable<ScriptRule['afterClick']>): boolean {
  return (
    argv[0] === 'agent-device' &&
    argv.some((word) => word === 'click' || word === 'press') &&
    argv.some((word) => word === button.ref || word.toLowerCase().split(/\W+/).includes(button.label.toLowerCase()))
  );
}

export function matchRule(
  rules: ScriptRule[],
  argv: string[],
  cwdRelative: string,
  history: Earlier[] = [],
  startedAt: number = Date.now(),
): ScriptRule | null {
  for (const rule of rules) {
    if (rule.cwd !== undefined && rule.cwd !== cwdRelative) continue;
    const args = rule.androidFlags ? androidOperands(argv) : argv;
    const same = (rule.prefix || args.length === rule.argv.length) && startsWith(args, rule.argv);
    const includes = (rule.includes ?? []).every((word) => words(argv).includes(word));
    const excluded = (rule.excludes ?? []).some((word) => words(argv).includes(word));
    if (same && includes && !excluded && ranBefore(history, rule)) {
      if (rule.onClick && !clicksButton(argv, rule.onClick)) {
        const stdout = argv.includes('click') || argv.includes('press') ? 'Click sent.\n' : 'OK\n';
        return { ...rule, stdout, source: 'synthetic', note: 'The submit button was not clicked.' };
      }
      const button = rule.afterClick;
      if (button || rule.slotLines) {
        const successful = history.filter(
          (call) => call.kind === 'scripted' && call.exitCode === 0 && !answeredHelp(call),
        );
        if (button && !successful.some((call) => clicksButton(call.argv, button))) continue;
        if (rule.slotLines) {
          const launched = successful
            .filter((call) => call.argv[0] === 'ios' && !call.argv.includes('--plan'))
            .map((call) => words(call.argv));
          const lines = Object.entries(rule.slotLines).filter(([slot]) =>
            launched.some((launch) => launch[launch.indexOf('--slot') + 1] === slot),
          );
          return { ...rule, stdout: rule.stdout + lines.map(([, line]) => line).join('') };
        }
      }
      if (!rule.share) return rule;
      const previous = history.findLast(
        (each) =>
          each.kind === 'scripted' &&
          each.exitCode === 0 &&
          !answeredHelp(each) &&
          startsWith(each.argv, ['share', 'ios']),
      );
      return { ...rule, ...shareResponse(rule.share, argv, startedAt, previous) };
    }
  }
  return null;
}

/** The rule whose options read argv: the rule that answers it, else the first rule with options for that command. */
export function optionsRule(rules: ScriptRule[], argv: string[], answering: ScriptRule | null): ScriptRule | null {
  return answering ?? rules.find((rule) => rule.options !== undefined && startsWith(argv, rule.argv)) ?? null;
}

const HELP = ['-h', '--help'];

/**
 * What the real CLI runs for a help or version request on `rule`'s command: `--version`, which `define-op.ts` checks
 * before help, or its words and `--help`, so a command line the real parser reads differently never runs a command.
 */
export function shownInstead(rule: ScriptRule, argv: string[]): string[] {
  return isVersion(argv) ? ['--version'] : [...rule.argv.filter((word) => !word.startsWith('-')), '--help'];
}

const beforeDash = (argv: string[]): string[] => {
  const end = argv.indexOf('--');
  return end === -1 ? argv : argv.slice(0, end);
};

const isHelp = (argv: string[]): boolean => beforeDash(argv).some((word) => HELP.includes(word));

const isVersion = (argv: string[]): boolean =>
  beforeDash(argv).some((word) => word === '--version' || word.startsWith('-V'));

/** Whether the CLI answers `argv` with help or its version instead of running the command, as `define-op.ts` reads it. */
export function asksHelpOrVersion(argv: string[]): boolean {
  return isHelp(argv) || isVersion(argv);
}

/** Whether a logged call was a help or version request: the parser's reading when one was logged, else the argv's. */
export function answeredHelp(invocation: Pick<Invocation, 'argv' | 'help'>): boolean {
  return invocation.help ?? asksHelpOrVersion(invocation.argv);
}

/** The part of `packages/stim-cli/src/cli/define-op.ts` the scripted stim parses with. */
export interface Parser<Op = unknown> {
  CliUsageError: abstract new (...args: never[]) => Error;
  defineOp(definition: {
    name: string;
    description: string;
    arguments?: string;
    options?: Record<string, { flags: string; description: string }>;
    commands?: readonly Op[];
    run?(): unknown;
  }): Op;
  runCli(op: Op, args: string[], context: { version: string }): Promise<number>;
}

/**
 * Reads `argv` against the options of `rule`, spelled as `--help` lists them (`-b, --branch <name>`,
 * `--view-password [value]`), with the CLI's own parser in `packages/stim-cli/src/cli/define-op.ts`: a help or
 * version request, the refusal of a command line the CLI does not accept, or neither.
 */
export async function readOptions<Op>(
  parser: Parser<Op>,
  rule: ScriptRule,
  argv: string[],
): Promise<{ help: boolean; refusal: string | null }> {
  if (!rule.options) return { help: isHelp(argv), refusal: null };
  let ran = false;
  const leaf = parser.defineOp({
    name: rule.argv.at(-1) ?? '',
    arguments: '[operands...]',
    description: '',
    options: Object.fromEntries(rule.options.map((flags, index) => [`option${index}`, { flags, description: '' }])),
    run: () => {
      ran = true;
    },
  });
  const op = rule.argv
    .slice(0, -1)
    .reduceRight((child, name) => parser.defineOp({ name, description: '', commands: [child] }), leaf);
  const { stdout, stderr } = process;
  const out = stdout.write;
  const err = stderr.write;
  stdout.write = () => true;
  stderr.write = () => true;
  try {
    await parser.runCli(op, argv.slice(1), { version: '0.0.0' });
  } catch (error) {
    if (error instanceof parser.CliUsageError) return { help: false, refusal: `${error.message}\n` };
    throw error;
  } finally {
    stdout.write = out;
    stderr.write = err;
  }
  return { help: !ran, refusal: null };
}

export function isBlanked(blank: string[][], argv: string[]): boolean {
  return blank.some((prefix) => startsWith(argv, prefix));
}

export function unscriptedMessage(argv: string[]): string {
  return `stim: "stim ${argv.join(' ')}" is not available in this evaluation; only the commands the task needs are scripted.\n`;
}
