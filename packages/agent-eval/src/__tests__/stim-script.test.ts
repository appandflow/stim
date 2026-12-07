import { expect, test } from 'vitest';
import * as parser from '../../../stim-cli/src/cli/define-op.ts';
import { isBlanked, matchRule, optionsRule, readOptions, relativeCwd, shownInstead } from '../stim-script.ts';
import type { ScriptRule } from '../types.ts';

const rule = (extra: Partial<ScriptRule>): ScriptRule => ({
  argv: ['logs'],
  stdout: 'x',
  source: 'synthetic',
  note: 'test',
  ...extra,
});

test('an exact rule does not match extra arguments, a prefix rule does', () => {
  expect(matchRule([rule({})], ['logs', '--errors'], '.')).toBeNull();
  expect(matchRule([rule({ prefix: true })], ['logs', '--errors'], '.')).not.toBeNull();
});

test('a rule with excludes does not answer a command that holds one of them, in either spelling', () => {
  const rules = [rule({ prefix: true, excludes: ['--grep'] })];
  expect(matchRule(rules, ['logs', '--source', 'build'], '.')).not.toBeNull();
  expect(matchRule(rules, ['logs', '--grep', 'x'], '.')).toBeNull();
  expect(matchRule(rules, ['logs', '--grep=x'], '.')).toBeNull();
});

test('a rule with values answers only when each named option has a matching value, in either spelling', () => {
  const rules = [rule({ prefix: true, includes: ['--grep'], values: { '--grep': '^.{0,2}$' } })];
  expect(matchRule(rules, ['logs', '--grep', 'ab'], '.')).not.toBeNull();
  expect(matchRule(rules, ['logs', '--grep=ab'], '.')).not.toBeNull();
  expect(matchRule(rules, ['logs', '--grep', 'abc'], '.')).toBeNull();
  expect(matchRule(rules, ['logs', '--grep', 'abc', '--grep', 'ab'], '.')).not.toBeNull();
  expect(matchRule(rules, ['logs', '--grep=ab', '--grep', 'abc'], '.')).toBeNull();
});

test('a prefix longer than the command never matches, so a bare gc is not a dry run', () => {
  expect(matchRule([rule({ argv: ['gc', '--dry-run'], prefix: true })], ['gc'], '.')).toBeNull();
});

test('the first rule whose directory fits answers, so one command can refuse in one directory and work in another', () => {
  const rules = [rule({ cwd: '.', exit: 1 }), rule({ cwd: 'apps/mobile', exit: 0 })];
  expect(matchRule(rules, ['logs'], '.')?.exit).toBe(1);
  expect(matchRule(rules, ['logs'], 'apps/mobile')?.exit).toBe(0);
  expect(matchRule(rules, ['logs'], 'apps/docs')).toBeNull();
});

test('a rule with after answers only once each listed command ran earlier, with its exit code when given', () => {
  const rules = [
    rule({ argv: ['ios'], after: [{ argv: ['settings', 'set', 'disk.minFreeGb'], exit: 0 }] }),
    rule({ argv: ['ios'], exit: 1 }),
  ];
  const fix = { argv: ['settings', 'set', 'disk.minFreeGb', '40'], exitCode: 0, kind: 'scripted' as const };
  expect(matchRule(rules, ['ios'], '.', [])?.exit).toBe(1);
  expect(matchRule(rules, ['ios'], '.', [{ ...fix, exitCode: 1 }])?.exit).toBe(1);
  expect(matchRule(rules, ['ios'], '.', [fix])?.exit).toBeUndefined();
  const retry = [rule({ argv: ['stop'], after: [{ argv: ['stop'] }] }), rule({ argv: ['stop'], exit: 1 })];
  const stop = { argv: ['stop'], exitCode: 1 };
  expect(matchRule(retry, ['stop'], '.', [{ ...stop, kind: 'scripted' }])?.exit).toBeUndefined();
  expect(matchRule(retry, ['stop'], '.', [{ ...stop, kind: 'refused' }])?.exit).toBe(1);
  expect(matchRule(retry, ['stop'], '.', [{ ...stop, kind: 'unscripted' }])?.exit).toBe(1);
  const help = { argv: ['settings', 'set', '--help'], exitCode: 0, kind: 'scripted' as const };
  const afterSet = [rule({ argv: ['ios'], after: [{ argv: ['settings', 'set'] }] }), rule({ argv: ['ios'], exit: 1 })];
  expect(matchRule(afterSet, ['ios'], '.', [help])?.exit).toBe(1);
  expect(matchRule(afterSet, ['ios'], '.', [{ ...help, argv: ['settings', 'set', '--version'] }])?.exit).toBe(1);
});

test('a rule with after reads help in an earlier call as the parser logged it', () => {
  const rules = [rule({ argv: ['ios'], after: [{ argv: ['logs'] }] }), rule({ argv: ['ios'], exit: 1 })];
  const grep = { argv: ['logs', '--grep', '--help'], exitCode: 0, kind: 'scripted' as const };
  expect(matchRule(rules, ['ios'], '.', [{ ...grep, help: false }])?.exit).toBeUndefined();
  expect(matchRule(rules, ['ios'], '.', [{ ...grep, help: true }])?.exit).toBe(1);
  expect(matchRule(rules, ['ios'], '.', [grep])?.exit).toBe(1);
  expect(matchRule(rules, ['ios'], '.', [{ ...grep, argv: ['logs', '--', '--help'] }])?.exit).toBeUndefined();
});

test('a rule with includes answers only when argv holds each word, an --option=value counting as two', () => {
  const rules = [
    rule({ argv: ['share'], prefix: true, includes: ['--control'], exit: 0 }),
    rule({ argv: ['share'], prefix: true, exit: 1 }),
  ];
  expect(matchRule(rules, ['share', 'ios', '--expires', '30', '--control'], '.')?.exit).toBe(0);
  expect(matchRule(rules, ['share', 'ios'], '.')?.exit).toBe(1);
  const scoped = [rule({ argv: ['settings'], prefix: true, includes: ['--scope', 'committed'] })];
  expect(matchRule(scoped, ['settings', 'set', 'k', 'v', '--scope=committed'], '.')).not.toBeNull();
  expect(matchRule(scoped, ['settings', 'set', 'k', 'v', '--scope', 'machine'], '.')).toBeNull();
});

const OPTIONS = ['--control', '--expires <minutes>', '--view-password [value]', '-b, --branch <name>', '--json'];

test.each([
  [['share', 'ios', '--control', '--expires', '15'], null],
  [['share', 'ios', '--jsno'], "error: unknown option '--jsno'\n(Did you mean --json?)\n"],
  [['share', 'ios', '--expires'], "error: option '--expires <minutes>' argument missing\n"],
  [['share', 'ios', '--', '--anything'], null],
  [['share', 'ios', '--versio'], "error: unknown option '--versio'\n(Did you mean --version?)\n"],
  [['share', 'ios', '-bfeature'], null],
])('options on a rule answer %j as the CLI parser does', async (argv, expected) => {
  expect(await readOptions(parser, rule({ argv: ['share', 'ios'], options: OPTIONS }), argv)).toMatchObject({
    help: false,
    refusal: expected,
  });
});

test('options read the operands of a command line, so a rule can name the path it creates', async () => {
  const add = rule({ argv: ['worktree', 'add'], options: ['-b, --branch <branch>', '--refresh'] });
  expect((await readOptions(parser, add, ['worktree', 'add', '-b', 'x', '.worktrees/x'])).operands).toEqual([
    '.worktrees/x',
  ]);
  expect((await readOptions(parser, add, ['worktree', 'add', '--branch=x', '.worktrees/x', 'main'])).operands).toEqual([
    '.worktrees/x',
    'main',
  ]);
});

test.each([
  [['logs', '--help'], true],
  [['logs', '--grep', '--help'], false],
  [['logs', '--', '--help'], false],
  [['logs', '--version'], true],
])('a help or version request on a rule with options: %j', async (argv, help) => {
  expect((await readOptions(parser, rule({ argv: ['logs'], options: ['--grep <re>'] }), argv)).help).toBe(help);
});

test('a command line no rule answers is read with the options of the first rule for its command', () => {
  const plan = rule({ argv: ['ios'], prefix: true, includes: ['--plan'], options: ['--plan'] });
  const stop = rule({ argv: ['stop'] });
  expect(optionsRule([stop, plan], ['ios', '--help'], null)).toBe(plan);
  expect(optionsRule([stop, plan], ['stop', '--help'], stop)).toBe(stop);
  expect(optionsRule([stop, plan], ['logs', '--help'], null)).toBeNull();
});

test('a help or version request runs only help or version in the real CLI', () => {
  const set = rule({ argv: ['settings', 'set'], prefix: true, options: ['--scope <scope>'] });
  expect(shownInstead(set, ['settings', 'set', 'k', '--scope', '-h'])).toEqual(['settings', 'set', '--help']);
  expect(shownInstead(set, ['settings', 'set', '--version'])).toEqual(['--version']);
  expect(shownInstead(set, ['settings', 'set', '--help', '--version'])).toEqual(['--version']);
  expect(shownInstead(set, ['settings', 'set', '-h', '-V'])).toEqual(['--version']);
});

test('the directory is relative to the workspace root', () => {
  expect(relativeCwd('/w', '/w')).toBe('.');
  expect(relativeCwd('/w', '/w/apps/mobile')).toBe('apps/mobile');
});

test('blanking a guide topic blanks its sections too', () => {
  expect(isBlanked([['guide', 'errors']], ['guide', 'errors', 'STIM_NO_PROJECT'])).toBe(true);
  expect(isBlanked([['guide', 'errors']], ['guide', 'agent'])).toBe(false);
});
