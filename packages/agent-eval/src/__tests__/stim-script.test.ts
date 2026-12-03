import { expect, test } from 'vitest';
import { isBlanked, matchRule, readOptions, relativeCwd } from '../stim-script.ts';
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
  [['share', 'ios', '--expires=15', '--json'], null],
  [['share', 'ios', '--expires', '-5'], null],
  [['share', 'ios', '--view-password'], null],
  [['share', 'ios', '--view-password', 'secret-value', '--json'], null],
  [['worktree', 'add', '-b', 'x', '--branch=y'], null],
  [['share', 'ios', '--view-password', '--interactive'], "error: unknown option '--interactive'\n"],
  [['share', 'ios', '--jsno'], "error: unknown option '--jsno'\n(Did you mean --json?)\n"],
  [['share', 'ios', '--json=false'], "error: unknown option '--json=false'\n"],
  [['share', 'ios', '--expires'], "error: option '--expires <minutes>' argument missing\n"],
  [['share', 'ios', '--', '--anything'], null],
])('options on a rule answer %j as commander does', (argv, expected) => {
  expect(readOptions(rule({ options: OPTIONS }), argv)).toEqual({ help: false, refusal: expected });
});

test.each([
  [['logs', '--help'], true],
  [['logs', '-h', '--bogus'], true],
  [['logs', '--grep', '--help'], false],
  [['logs', '--', '--help'], false],
])('a help request on a rule with options: %j', (argv, help) => {
  expect(readOptions(rule({ options: ['--grep <re>'] }), argv).help).toBe(help);
});

test('the directory is relative to the workspace root', () => {
  expect(relativeCwd('/w', '/w')).toBe('.');
  expect(relativeCwd('/w', '/w/apps/mobile')).toBe('apps/mobile');
});

test('blanking a guide topic blanks its sections too', () => {
  expect(isBlanked([['guide', 'errors']], ['guide', 'errors', 'STIM_NO_PROJECT'])).toBe(true);
  expect(isBlanked([['guide', 'errors']], ['guide', 'agent'])).toBe(false);
});
