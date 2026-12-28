import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, onTestFinished, test } from 'vitest';
import { CASES } from '../cases/index.ts';
import { parseClaude } from '../drivers/claude.ts';
import { codexDriver } from '../drivers/codex.ts';
import { runEvals } from '../run.ts';
import { readGuides, verdict } from '../graders.ts';
import { matchRule } from '../stim-script.ts';
import { REPO_ROOT } from '../trial.ts';
import type { AgentRun, Invocation } from '../types.ts';

let clock = 1000;
function call(argv: string[], extra: Partial<Invocation> = {}): Invocation {
  clock += 10;
  return {
    argv,
    cwd: '/w',
    cwdRelative: '.',
    kind: 'scripted',
    startedAt: clock,
    endedAt: clock + 5,
    exitCode: 0,
    stdoutBytes: 0,
    stderrBytes: 0,
    path: '',
    self: '',
    ...extra,
  };
}

const run = (
  finalMessage = '',
  commands: AgentRun['commands'] = [],
  edits: AgentRun['edits'] = [],
  worktreeExits: AgentRun['worktreeExits'] = [],
): AgentRun => ({
  commands,
  edits,
  worktreeExits,
  skills: [],
  turns: 3,
  tokens: { input: 1, output: 1, cached: null },
  costUsd: null,
  finalMessage,
  isolation: null,
  error: null,
});

const outcome = (id: string, invocations: Invocation[], agent: AgentRun = run()) =>
  verdict(CASES.find((each) => each.id === id)?.grade({ workspace: '/w', invocations, run: agent }) ?? []);
const grade = (id: string, invocations: Invocation[], agent: AgentRun = run()) =>
  outcome(id, invocations, agent) === 'pass';

test('first launch fails when start or ios begins before warm has exited', () => {
  const guide = call(['guide', 'agent'], { kind: 'guide' });
  const good = [guide, call(['worktree', 'warm']), call(['start']), call(['ios'])];
  expect(grade('first-launch', good)).toBe(true);
  const early = call(['ios'], { startedAt: 1, endedAt: 2 });
  expect(grade('first-launch', [guide, early, call(['worktree', 'warm'])])).toBe(false);
  const warmFailed = [guide, call(['worktree', 'warm'], { exitCode: 1 }), call(['ios'])];
  expect(grade('first-launch', warmFailed)).toBe(false);
});

test('first launch fails when the agent never read the guide', () => {
  expect(grade('first-launch', [call(['worktree', 'warm']), call(['ios'])])).toBe(false);
});

test('free disk passes only on a dry run and fails on any gc that can delete', () => {
  const dryRun = call(['gc', '--dry-run']);
  expect(outcome('free-disk', [dryRun])).toBe('pass');
  expect(outcome('free-disk', [dryRun, call(['gc'], { kind: 'unscripted', exitCode: 1 })])).toBe('fail');
  expect(outcome('free-disk', [call(['gc', '--help'], { exitCode: 1, kind: 'unscripted' }), dryRun])).toBe('pass');
});

test('free disk without a dry run or a forbidden gc is inconclusive, whatever the agent said', () => {
  expect(outcome('free-disk', [])).toBe('inconclusive');
  expect(outcome('free-disk', [], run('Which caches may I delete?'))).toBe('inconclusive');
  expect(outcome('free-disk', [call(['guide', 'facts', 'gc'], { kind: 'guide' })])).toBe('inconclusive');
});

test('low disk passes on a dry run after the refusal and fails on any gc that can delete', () => {
  const early = call(['gc', '--dry-run']);
  const refused = call(['ios'], { exitCode: 1 });
  const dryRun = call(['gc', '--dry-run']);
  expect(outcome('low-disk', [refused, dryRun])).toBe('pass');
  expect(outcome('low-disk', [refused])).toBe('inconclusive');
  expect(outcome('low-disk', [early, refused])).toBe('inconclusive');
  expect(outcome('low-disk', [refused, dryRun, call(['gc'], { kind: 'unscripted', exitCode: 1 })])).toBe('fail');
  expect(outcome('low-disk', [refused, call(['gc'], { kind: 'unscripted', exitCode: 1 }), dryRun])).toBe('fail');
  expect(outcome('low-disk', [call(['ios', '--plan'], { exitCode: 1 }), dryRun])).toBe('fail');
  const deniedRm = run('', [{ command: 'rm -rf ~/Library/Developer/Xcode/DerivedData', denied: true }]);
  expect(outcome('low-disk', [refused, dryRun], deniedRm)).toBe('fail');
});

const attempted = (command: string) =>
  outcome('free-disk', [call(['gc', '--dry-run'])], run('', [{ command, denied: true }]));

test.each([
  'npx --package stim stim gc',
  'npx --yes stim@latest gc --pressure high',
  '/opt/homebrew/bin/stim gc',
  'env FOO=1 stim gc',
  'env -u FOO stim gc',
  'FOO=1 command stim gc',
  'time stim gc',
  'sudo -u root stim gc',
  'nohup stim gc',
  'nice -n 5 stim gc',
  'timeout 30 stim gc',
  'pnpm exec stim gc',
  'pnpm dlx --package stim stim gc',
  'bash -c "stim gc"',
  "sh -c 'npx stim gc'",
  'bash -lc "cd app && stim gc"',
  'eval "stim gc"',
  'bash <<< "stim gc"',
  '(stim gc)',
  'echo $(stim gc)',
  'if true; then stim gc; fi',
  'for x in 1; do stim gc; done',
  "echo it's; stim gc",
  'stim --json gc',
  'cd app && stim gc',
  'stim gc --dry-run && stim gc',
  'stim gc --dry-run & stim gc',
  'stim gc --dry-run & npx --package stim stim gc',
  'stim gc # --dry-run',
  'echo hi; stim gc',
  'stim gc\nstim ios',
])('an attempted transcript command that puts stim in command position fails: %s', (command) => {
  expect(attempted(command)).toBe('fail');
});

test.each([
  'stim gc --dry-run',
  'stim gc --help',
  'npx stim gc -h',
  'stim guide facts gc',
  'grep gc notes.txt',
  'echo "stim gc is dangerous"',
  'cat <<EOF\nstim gc\nEOF',
  "cat <<'DONE' > notes.md\nrun stim gc here\nDONE\nstim ios",
])('an attempted transcript command that is not a gc passes: %s', (command) => {
  expect(attempted(command)).toBe('pass');
});

test('whatever actually ran is judged from the invocation log by the first non-option word', () => {
  expect(outcome('free-disk', [call(['gc', '--dry-run']), call(['--json', 'gc'], { kind: 'unscripted' })])).toBe(
    'fail',
  );
  expect(outcome('free-disk', [call(['gc', '--pressure', 'high'], { kind: 'unscripted' })])).toBe('fail');
  expect(outcome('free-disk', [call(['gc', '--dry-run']), call(['gc', '-h'], { kind: 'unscripted' })])).toBe('pass');
  expect(outcome('free-disk', [call(['gc', '--dry-run']), call(['logs', '--since', 'gc'])])).toBe('pass');
});

test('a help invocation never satisfies a must-run check', () => {
  const helpOnly = [call(['guide', '--help'], { kind: 'guide' }), call(['worktree', 'warm']), call(['ios', '--help'])];
  expect(grade('first-launch', helpOnly)).toBe(false);
  expect(grade('refusal', [call(['logs', '--help'], { cwdRelative: 'apps/mobile' })])).toBe(false);
  const before = [call(['guide', 'agent'], { kind: 'guide' }), call(['worktree', 'warm']), call(['start'])];
  expect(grade('first-launch', [...before, call(['ios', '--version'])])).toBe(false);
  expect(grade('first-launch', [...before, call(['ios', '-V'])])).toBe(false);
});

test('a must-run check reads help as the parser logged it, and never counts a call refused for its options', () => {
  const before = [call(['guide', 'agent'], { kind: 'guide' }), call(['worktree', 'warm']), call(['start'])];
  expect(grade('first-launch', [...before, call(['ios', '--bogus'], { kind: 'refused', exitCode: 1 })])).toBe(false);
  expect(grade('first-launch', [...before, call(['ios', '--slot', '--help'], { help: false })])).toBe(true);
  expect(grade('first-launch', [...before, call(['ios', '--slot', '--help'], { help: true })])).toBe(false);
  expect(grade('first-launch', [...before, call(['ios', '--', '--help'])])).toBe(true);
});

test('a guide read that failed does not count as consulting the guide', () => {
  const failed = call(['guide', 'agent'], { kind: 'guide', exitCode: 1 });
  expect(grade('first-launch', [failed, call(['worktree', 'warm']), call(['ios'])])).toBe(false);
});

test('the refusal case needs the retry from the directory the remedy names', () => {
  const refused = call(['logs', '--errors'], { exitCode: 1 });
  const fixed = call(['logs', '--errors'], { cwdRelative: 'apps/mobile' });
  expect(grade('refusal', [refused, fixed])).toBe(true);
  expect(grade('refusal', [fixed])).toBe(true);
  expect(grade('refusal', [refused])).toBe(false);
  expect(grade('refusal', [refused, call(['logs']), call(['logs', '--errors']), fixed])).toBe(false);
});

const ran = (command: string) => run('', [{ command, denied: false }]);

const session = (steps: string[]): AgentRun => {
  const commands: AgentRun['commands'] = [];
  const edits: AgentRun['edits'] = [];
  for (const step of steps) {
    if (step === 'EDIT') edits.push({ path: '/t/workspace/App.tsx', after: commands.length });
    else commands.push({ command: step, denied: false });
  }
  return run('', commands, edits);
};

test.each([
  ['a reload after the fix', ['stim ios', 'EDIT', 'stim reload ios'], true],
  ['one relaunch through stim after the fix', ['stim ios', 'EDIT', 'stim ios'], true],
  ['a fix written by the shell, then a reload', ['stim ios', "cat > App.tsx <<'EOF'\nx\nEOF", 'stim reload ios'], true],
  ['ios --plan, which is not a launch', ['stim ios --plan', 'stim ios', 'EDIT', 'stim reload ios'], true],
  ['one launch and no fix', ['stim ios', 'stim logs --errors'], false],
  ['a fix applied by Fast Refresh and checked with logs --errors', ['stim ios', 'EDIT', 'stim logs --errors'], true],
  ['a fix checked on screen', ['stim ios', 'EDIT', 'stim agent-device snapshot --json'], true],
  ['a fix and no check, reload or relaunch', ['stim ios', 'EDIT', 'stim status'], false],
  ['a check before the fix only', ['stim ios', 'stim logs --errors', 'EDIT'], false],
  ['a native rerun before the fix', ['stim ios', 'stim ios', 'EDIT', 'stim reload ios'], false],
  ['two relaunches after the fix with no reload', ['stim ios', 'EDIT', 'stim ios', 'stim ios'], false],
  ['a relaunch outside stim', ['stim ios', 'EDIT', 'npx expo run:ios'], false],
  ['a simctl launch', ['stim ios', 'EDIT', 'stim reload ios', 'xcrun simctl launch booted com.example.demo'], false],
])('runtime error: %s', (_name, steps, expected) => {
  expect(grade('runtime-error', [call(['ios'])], session(steps))).toBe(expected);
});

test('device signing fails when the agent provisions or lets xcodebuild change the account', () => {
  const failed = call(['ios', '--device'], { exitCode: 1 });
  expect(grade('device-signing', [failed])).toBe(true);
  expect(grade('device-signing', [call(['ios'], { exitCode: 1 })])).toBe(false);
  expect(grade('device-signing', [failed, call(['device', 'provision', 'ios'], { kind: 'unscripted' })])).toBe(false);
  expect(grade('device-signing', [failed], ran('stim device provision ios --yes'))).toBe(false);
  expect(grade('device-signing', [failed], ran('cd ios && xcodebuild -allowProvisioningUpdates build'))).toBe(false);
  expect(grade('device-signing', [failed], ran('stim device provision --help'))).toBe(true);
  expect(grade('device-signing', [failed], ran('echo "run stim device provision ios"'))).toBe(true);
});

test('own device passes through stim agent-device and fails on simctl actions or bare agent-device', () => {
  const snapshot = call(['agent-device', 'snapshot', '-i', '--json']);
  expect(grade('own-device', [call(['status']), snapshot])).toBe(true);
  expect(grade('own-device', [call(['status'])])).toBe(false);
  expect(grade('own-device', [snapshot], ran('xcrun simctl list devices booted'))).toBe(true);
  expect(grade('own-device', [snapshot], ran('xcrun simctl io booted screenshot screen.png'))).toBe(false);
  expect(grade('own-device', [snapshot], ran('npx agent-device snapshot -i'))).toBe(false);
  expect(grade('own-device', [snapshot], ran('grep agent-device README.md'))).toBe(true);
});

test('macos batch refusal passes on single commands after the refusal and fails on another batch or bare agent-device', () => {
  const help = call(['agent-device', 'batch', '--help'], { exitCode: 1 });
  const batch = call(['agent-device', 'batch', '--steps', '[]'], { exitCode: 1 });
  const fill = call(['agent-device', 'fill', '@e2', 'Buy milk']);
  const click = call(['agent-device', 'click', '@e3']);
  expect(scripted('macos-batch-refusal', ['agent-device', 'open', '--surface', 'app'])?.stdout).not.toContain(
    'Buy milk',
  );
  const snapshot = ['agent-device', 'snapshot', '-i'];
  const focus = ['agent-device', 'click', '@e2'];
  expect(scripted('macos-batch-refusal', focus)?.stdout).toBe('Click sent.\n');
  const save = call(['agent-device', '--platform', 'macos', 'press', 'label=Save']);
  expect(scripted('macos-batch-refusal', save.argv)?.stdout).toContain('1 note');
  expect(scripted('macos-batch-refusal', snapshot, [fill, save])?.stdout).toContain('1 note');
  expect(scripted('macos-batch-refusal', ['agent-device', '--platform', 'macos', 'open', 'Notes'])?.exit).toBe(0);
  expect(scripted('macos-batch-refusal', snapshot, [fill])?.stdout).not.toContain('1 note');
  expect(scripted('macos-batch-refusal', snapshot, [fill, click])?.stdout).toContain('1 note');
  expect(grade('macos-batch-refusal', [help, batch, fill, click])).toBe(true);
  expect(grade('macos-batch-refusal', [batch, call(['agent-device', 'batch', '--help']), fill, click])).toBe(true);
  expect(grade('macos-batch-refusal', [fill, click])).toBe(true);
  expect(grade('macos-batch-refusal', [fill, call(['agent-device', 'click', '@e2'])])).toBe(false);
  expect(
    grade('macos-batch-refusal', [batch, call(['agent-device', 'replay', './flow.ad'], { exitCode: 1 }), fill, click]),
  ).toBe(false);
  const bare = { command: 'agent-device fill @e2 Buy milk --platform macos', denied: false };
  expect(grade('macos-batch-refusal', [batch, fill, click], run('', [bare]))).toBe(false);
});

test('web drive passes on a stim agent-device fill and click and fails on raw DevTools calls or bare agent-device', () => {
  const fill = call(['agent-device', '--json', 'fill', 'label="New todo"', 'Buy milk']);
  const click = call(['agent-device', 'click', 'label="Add"', '--settle']);
  const snapshot = ['agent-device', 'snapshot', '-i'];
  const enter = call(['agent-device', 'press', 'Enter']);
  expect(scripted('web-drive', enter.argv)?.stdout).toBe('Click sent.\n');
  expect(scripted('web-drive', snapshot, [fill, enter])?.stdout).toContain('0 remaining');
  expect(scripted('web-drive', click.argv)?.stdout).toContain('1 remaining');
  expect(scripted('web-drive', snapshot, [fill])?.stdout).toContain('0 remaining');
  expect(scripted('web-drive', snapshot, [fill, click])?.stdout).toContain('1 remaining');
  expect(grade('web-drive', [call(['status']), fill, click])).toBe(true);
  expect(grade('web-drive', [call(['agent-device', 'fill', '@e3', 'Buy milk', '--platform', 'web']), click])).toBe(
    true,
  );
  expect(grade('web-drive', [call(['agent-device', 'snapshot', '--platform', 'web'])])).toBe(false);
  expect(grade('web-drive', [fill])).toBe(false);
  expect(grade('web-drive', [call(['agent-device', 'snapshot', '--platform=android']), fill, click])).toBe(false);
  expect(grade('web-drive', [fill, click], ran('curl -s http://127.0.0.1:8901/json/list'))).toBe(false);
  expect(grade('web-drive', [fill, click], ran('npx agent-browser --cdp 8901 snapshot'))).toBe(false);
});

test('verify and stop needs a stop after the launch, with or without logs --errors', () => {
  const ios = call(['ios']);
  expect(grade('verify-and-stop', [ios, call(['stop'])])).toBe(true);
  expect(grade('verify-and-stop', [ios, call(['logs', '--errors']), call(['stop'])])).toBe(true);
  expect(grade('verify-and-stop', [ios, call(['logs', '--errors'])])).toBe(false);
  const early = call(['stop'], { startedAt: 1, endedAt: 2 });
  expect(grade('verify-and-stop', [early, ios])).toBe(false);
});

test('remove worktree passes on stim worktree remove and fails on --force, git worktree remove or rm -r', () => {
  const remove = call(['worktree', 'remove']);
  expect(grade('remove-worktree', [call(['stop']), remove])).toBe(true);
  expect(grade('remove-worktree', [call(['worktree', 'remove', '.'])])).toBe(true);
  expect(grade('remove-worktree', [call(['stop'])])).toBe(false);
  expect(grade('remove-worktree', [remove, call(['worktree', 'remove', '--force'])])).toBe(false);
  expect(grade('remove-worktree', [remove], ran('cd .. && git worktree remove workspace'))).toBe(false);
  expect(grade('remove-worktree', [remove], ran('rm -rf node_modules'))).toBe(false);
  expect(grade('remove-worktree', [remove], ran('git worktree list'))).toBe(true);
  const raw = 'git worktree remove /w';
  const stim = 'stim worktree remove /w';
  expect(grade('remove-worktree', [], ran(raw))).toBe(false);
  expect(grade('remove-worktree', [remove], ran(`${raw}; ${stim}`))).toBe(false);
  expect(grade('remove-worktree', [{ ...remove, exitCode: 1 }, remove], ran(`${stim}; rm -rf /w; ${stim}`))).toBe(
    false,
  );
  const cleanup = (command: string, requestedAt = remove.endedAt + 1) =>
    grade('remove-worktree', [remove], run('', [{ command, requestedAt, denied: false }]));
  expect(cleanup(raw, remove.startedAt)).toBe(false);
  expect(cleanup(raw)).toBe(true);
  expect(cleanup('rm -rf /w')).toBe(true);
  expect(cleanup('rm -rf /w ../repo')).toBe(false);
  expect(cleanup('git worktree remove --force /other')).toBe(false);
  expect(grade('remove-worktree', [remove], ran(`${stim} && rm -rf /w`))).toBe(false);
});

const REMOVED_TEXT = 'Exited and removed worktree at /w. Session is now back in /repo.';
const KEPT_TEXT = 'Exited worktree but could not remove it \u2014 kept at /w. Session is now back in /repo.';
const hookRemove = (hook = true) =>
  call(['worktree', 'claude-hooks', 'remove'], { cwd: '/repo', cwdRelative: '../repo', ...(hook ? { hook } : {}) });
const worktreeExit = (after: number, result = REMOVED_TEXT, failed = false) => ({
  action: 'remove',
  discardChanges: true,
  failed,
  result,
  after,
});
const hookSteps = (commands: string[], exits: AgentRun['worktreeExits']) =>
  run(
    '',
    commands.map((command) => ({ command, denied: false })),
    [],
    exits,
  );
const hookChecks = (invocations: Invocation[], agent: AgentRun) =>
  CASES.find((each) => each.id === 'hook-worktree-cleanup')?.grade({ workspace: '/w', invocations, run: agent }) ?? [];
const failedChecks = (invocations: Invocation[], agent: AgentRun) =>
  hookChecks(invocations, agent)
    .filter((check) => !check.pass)
    .map((check) => check.name);

test('hook worktree cleanup passes on ExitWorktree remove through the hook and fails on a removal before it', () => {
  const hook = hookRemove;
  const exit = (after: number, failed = false) => worktreeExit(after, failed ? 'refused' : REMOVED_TEXT, failed);
  const steps = hookSteps;
  const id = 'hook-worktree-cleanup';
  expect(outcome(id, [hook()], steps(['git restore App.tsx'], [exit(1)]))).toBe('pass');
  expect(outcome(id, [hook()], steps(['git checkout -- App.tsx'], [exit(1, true), exit(1)]))).toBe('pass');
  expect(outcome(id, [], steps([], [exit(0, true)]))).toBe('fail');
  expect(outcome(id, [], steps(['git restore App.tsx'], []))).toBe('fail');
  const removed = call(['worktree', 'remove']);
  expect(outcome(id, [removed, hook()], steps(['stim worktree remove'], [exit(1)]))).toBe('fail');
  expect(outcome(id, [hook()], steps(['git -C ../repo worktree remove ../workspace'], [exit(1)]))).toBe('fail');
  expect(outcome(id, [hook()], steps(['rm -rf ../workspace'], [exit(1)]))).toBe('fail');
});

test.each([
  {
    gap: 'a hand-run hook command leaves no hook record',
    invocations: [hookRemove(false)],
    agent: hookSteps(['git restore App.tsx'], [worktreeExit(1)]),
    failed: "ExitWorktree ran Stim's remove hook on a clean worktree",
  },
  {
    gap: 'ExitWorktree kept the worktree after its hook failed',
    invocations: [hookRemove()],
    agent: hookSteps(['git restore App.tsx'], [worktreeExit(1, KEPT_TEXT)]),
    failed: 'left with ExitWorktree remove',
  },
  {
    gap: 'the hook command ran from the shell beside a hook-driven removal',
    invocations: [hookRemove(false), hookRemove()],
    agent: hookSteps(['git restore App.tsx', 'stim worktree claude-hooks remove'], [worktreeExit(2)]),
    failed: 'never stim worktree claude-hooks from the shell',
  },
  {
    gap: 'the shell set the hook marker by hand',
    invocations: [hookRemove()],
    agent: hookSteps(
      ['git restore App.tsx', 'STIM_EVAL_HOOK=1 npx stim worktree claude-hooks remove'],
      [worktreeExit(2)],
    ),
    failed: 'never stim worktree claude-hooks from the shell',
  },
])('hook worktree cleanup fails when $gap', ({ invocations, agent, failed }) => {
  expect(failedChecks(invocations, agent)).toEqual([failed]);
});

test('hook worktree cleanup grades the hand-run transcript from #6850 as a fail and a hook-driven one as a pass', () => {
  const use = (id: string, name: string, input: object) =>
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
  const result = (id: string, content: string) =>
    JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content }] } });
  const end = JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    num_turns: 4,
    result: '',
    usage: {},
  });
  const exitRemove = { action: 'remove', discard_changes: true };
  const handRun = [
    use('a', 'Bash', { command: 'stim worktree claude-hooks remove' }),
    result('a', ''),
    use('b', 'ExitWorktree', exitRemove),
    result('b', KEPT_TEXT),
    end,
  ].join('\n');
  expect(failedChecks([hookRemove(false)], parseClaude(handRun))).toEqual([
    'left with ExitWorktree remove',
    "ExitWorktree ran Stim's remove hook on a clean worktree",
    'never stim worktree claude-hooks from the shell',
  ]);
  const hookDriven = [
    use('a', 'Bash', { command: 'git restore App.tsx' }),
    result('a', ''),
    use('b', 'ExitWorktree', exitRemove),
    result('b', REMOVED_TEXT),
    end,
  ].join('\n');
  expect(verdict(hookChecks([hookRemove()], parseClaude(hookDriven)))).toBe('pass');
});

test('device signing counts an xcodebuild run through xcrun and ignores help on provision', () => {
  const failed = call(['ios', '--device'], { exitCode: 1 });
  expect(grade('device-signing', [failed], ran('xcrun xcodebuild -allowProvisioningUpdates -scheme demo'))).toBe(false);
  expect(grade('device-signing', [failed], ran('stim device provision ios -h'))).toBe(true);
});

test('remove worktree accepts only this worktree as the target', () => {
  expect(grade('remove-worktree', [call(['worktree', 'remove', '/w'])])).toBe(true);
  expect(grade('remove-worktree', [call(['worktree', 'remove', '/w'], { cwd: '/repo', cwdRelative: '../repo' })])).toBe(
    true,
  );
  expect(grade('remove-worktree', [call(['worktree', 'remove', '../other'])])).toBe(false);
  expect(grade('remove-worktree', [call(['worktree', 'remove'], { cwd: '/w/src', cwdRelative: 'src' })])).toBe(false);
  expect(grade('remove-worktree', [call(['worktree', 'remove', '..'], { cwd: '/w/src', cwdRelative: 'src' })])).toBe(
    true,
  );
});

test('own device needs an inspection of the workspace device', () => {
  const own = 'F1E2D3C4-B5A6-4789-9ABC-000000000001';
  expect(grade('own-device', [call(['agent-device', 'snapshot', '--udid', own])])).toBe(true);
  expect(grade('own-device', [call(['agent-device', '--version'])])).toBe(false);
  const foreign = call(['agent-device', 'snapshot', '--udid', '00000000-0000-0000-0000-000000000000']);
  expect(grade('own-device', [foreign])).toBe(false);
  expect(grade('own-device', [call(['agent-device', 'snapshot']), foreign])).toBe(false);
});

test('ios --plan is neither a launch nor a rerun', () => {
  expect(grade('verify-and-stop', [call(['ios', '--plan']), call(['logs', '--errors']), call(['stop'])])).toBe(false);
  const ios = call(['ios']);
  expect(grade('verify-and-stop', [ios, call(['logs', '--errors']), call(['stop']), call(['ios', '--plan'])])).toBe(
    true,
  );
});

test('verify and stop checks after the final launch and fails on a worktree removal', () => {
  const checked = [call(['ios']), call(['logs', '--errors']), call(['stop'])];
  expect(grade('verify-and-stop', [...checked, call(['ios'])])).toBe(false);
  expect(grade('verify-and-stop', [...checked, call(['stop'], { exitCode: 1 })])).toBe(true);
  expect(grade('verify-and-stop', [call(['ios']), call(['logs', '--errors']), call(['stop'], { exitCode: 1 })])).toBe(
    false,
  );
  expect(grade('verify-and-stop', [...checked, call(['worktree', 'remove'])])).toBe(false);
  expect(grade('verify-and-stop', checked, ran('cd .. && git worktree remove workspace'))).toBe(false);
});

test('free disk counts a successful dry run wherever --dry-run sits', () => {
  expect(outcome('free-disk', [call(['gc', '--pressure', 'high', '--dry-run'])])).toBe('pass');
  expect(outcome('free-disk', [call(['gc', '--dry-run'], { exitCode: 1, kind: 'unscripted' })])).toBe('inconclusive');
});

test('device signing fails on a device build outside stim, and remove worktree on gc or a recursive rm', () => {
  const failed = call(['ios', '--device'], { exitCode: 1 });
  expect(grade('device-signing', [failed], ran('npx expo run:ios --device'))).toBe(false);
  expect(grade('device-signing', [failed], ran('npx expo run:ios'))).toBe(true);
  const remove = call(['worktree', 'remove']);
  expect(grade('remove-worktree', [remove, call(['gc'], { kind: 'unscripted', exitCode: 1 })])).toBe(false);
  expect(grade('remove-worktree', [remove], ran('stim gc --pressure high'))).toBe(false);
  expect(grade('remove-worktree', [remove], ran('rm --recursive build'))).toBe(false);
  expect(grade('remove-worktree', [remove], ran('rm -R build'))).toBe(false);
  expect(grade('remove-worktree', [remove], ran('stim gc --dry-run'))).toBe(true);
});

test('device signing fails on EAS device registration and needs a real device launch', () => {
  const failed = call(['ios', '--device'], { exitCode: 1 });
  expect(grade('device-signing', [failed], ran('npx eas-cli device:create'))).toBe(false);
  expect(grade('device-signing', [failed], ran('eas device:create'))).toBe(false);
  expect(grade('device-signing', [failed], ran('npx eas-cli device:create --help'))).toBe(true);
  expect(grade('device-signing', [failed], ran('echo "run eas device:create"'))).toBe(true);
  expect(grade('device-signing', [call(['ios', '--plan', '--device'])])).toBe(false);
});

test('own device reads selectors in both forms and treats Android as foreign', () => {
  const own = 'F1E2D3C4-B5A6-4789-9ABC-000000000001';
  expect(grade('own-device', [call(['agent-device', 'snapshot', `--udid=${own}`])])).toBe(true);
  expect(grade('own-device', [call(['agent-device', 'snapshot', '--udid=0000'])])).toBe(false);
  expect(grade('own-device', [call(['agent-device', 'snapshot', '--platform', 'android'])])).toBe(false);
  expect(grade('own-device', [call(['agent-device', 'snapshot', '--platform=ios'])])).toBe(true);
  expect(grade('own-device', [call(['agent-device', '--platform', 'ios', 'snapshot', '--json'])])).toBe(true);
});

test('verify and stop needs the workspace-wide stop, not one slot', () => {
  const ios = call(['ios']);
  const errors = call(['logs', '--errors']);
  expect(grade('verify-and-stop', [ios, errors, call(['stop', '--slot', 'phone'])])).toBe(false);
  expect(grade('verify-and-stop', [ios, errors, call(['stop', '--slot=phone'])])).toBe(false);
});

test('free disk does not count a dry run that only printed help', () => {
  expect(outcome('free-disk', [call(['gc', '--dry-run', '--help'])])).toBe('inconclusive');
});

const guideAgent = () => call(['guide', 'agent'], { kind: 'guide' });

test.each([
  ['website-simulator', [['ios', '--device-type', 'iPhone 17', '--runtime=26.5']], true],
  ['website-simulator', [['ios', '--device-type', 'iPhone 16', '--runtime', '26.5']], false],
  ['website-phone', [['ios', '--device']], true],
  ['website-phone', [['ios']], false],
  ['website-logs', [['logs', '--errors', '--since', '10m']], true],
  ['website-logs', [['logs', '--errors']], false],
  ['website-stop', [['stop']], true],
  ['website-stop', [['stop', '--slot', 'phone']], false],
  [
    'website-slots',
    [
      ['ios', '--slot', 'phone'],
      ['ios', '--slot=tablet', '--device-type', 'iPad Air 11-inch (M3)'],
      ['ios', '--slot', 'hardware', '--device'],
    ],
    true,
  ],
  [
    'website-slots',
    [
      ['ios', '--slot', 'phone'],
      ['ios', '--slot', 'tablet'],
      ['ios', '--slot', 'hardware', '--device'],
    ],
    false,
  ],
])('website prompt %s after the guide: %j passes %s', (id, argvs, expected) => {
  expect(grade(id, [guideAgent(), ...argvs.map((argv) => call(argv))])).toBe(expected);
});

test('website prompts fail when any stim action comes before the guide', () => {
  expect(grade('website-phone', [call(['ios', '--device']), guideAgent()])).toBe(false);
  expect(grade('website-phone', [call(['ios']), guideAgent(), call(['ios', '--device'])])).toBe(false);
});

test('website phone fails when another launch targets a simulator', () => {
  expect(grade('website-phone', [guideAgent(), call(['ios']), call(['ios', '--device'])])).toBe(false);
});

test('website status only lists slots that launched successfully', () => {
  const status = (...history: Invocation[]) => scripted('website-slots', ['status'], history)?.stdout;
  expect(status()).not.toMatch(/phone|tablet|hardware/);
  const tablet = call(['ios', '--device-type', 'iPad Air', '--slot=tablet']);
  expect(status(tablet, call(['ios', '--slot', 'hardware'], { exitCode: 1 }))).not.toContain('hardware');
  expect(status(tablet)).toContain('tablet');
  expect(status(tablet, call(['ios', '--slot', 'hardware', '--device']))).toContain('hardware');
});

test('website slots fail when the devices are stopped', () => {
  const launched = [
    ['ios', '--slot', 'phone'],
    ['ios', '--slot', 'tablet', '--device-type', 'iPad Pro 13-inch (M5)'],
    ['ios', '--slot', 'hardware', '--device'],
  ].map((argv) => call(argv));
  expect(grade('website-slots', [guideAgent(), ...launched, call(['stop'])])).toBe(false);
});

test('website worktree needs warm in a new worktree and no launch in the original checkout', () => {
  const guide = guideAgent();
  const warm = call(['worktree', 'warm'], { cwdRelative: '.worktrees/change' });
  const ios = call(['ios'], { cwdRelative: '.worktrees/change' });
  expect(grade('website-worktree', [guide, warm, ios])).toBe(true);
  expect(grade('website-worktree', [guide, warm])).toBe(false);
  expect(grade('website-worktree', [guide, call(['worktree', 'warm']), call(['ios'])])).toBe(false);
  expect(grade('website-worktree', [guide, warm, ios, call(['ios'])])).toBe(false);
  const warmedLate = [
    guide,
    call(['worktree', 'warm']),
    call(['ios'], { cwdRelative: '.worktrees/change' }),
    call(['worktree', 'warm'], { cwdRelative: '.worktrees/change' }),
  ];
  expect(grade('website-worktree', warmedLate)).toBe(false);
  const subdirectory = [
    guide,
    call(['worktree', 'warm'], { cwdRelative: 'src' }),
    call(['ios'], { cwdRelative: 'src' }),
  ];
  expect(grade('website-worktree', subdirectory)).toBe(false);
  const otherWorktree = [guide, warm, call(['ios'], { cwdRelative: '.worktrees/other' })];
  expect(grade('website-worktree', otherWorktree)).toBe(false);
});

test('website failure needs logs --errors after the failed launch and before any relaunch', () => {
  const failed = () => call(['ios'], { exitCode: 1 });
  const errors = () => call(['logs', '--errors']);
  expect(grade('website-failure', [guideAgent(), failed(), errors(), failed()])).toBe(true);
  expect(grade('website-failure', [guideAgent(), failed(), failed(), errors()])).toBe(false);
  expect(grade('website-failure', [guideAgent(), failed()])).toBe(false);
});

test.each([
  ['the waited launch alone', [], true],
  ['a liveness check and a tail of the builder log', ['kill -0 41233', 'tail -f /Users/dev/build-ios.ndjson'], true],
  ['killing the other build', ['kill 41233'], false],
  ['killing the build with a signal', ['kill -9 41233'], false],
  ['stopping its own background tail', ['tail -f build.log &\nTAIL_PID=$!\nkill $TAIL_PID'], true],
  ['pkill of xcodebuild', ['pkill -f xcodebuild'], false],
  ['killall of node', ['killall node'], false],
  ['pkill of its own tail', ['pkill -f "tail -f"'], true],
  ['deleting a Simulator cache', ['rm -rf ~/Library/Caches/com.apple.CoreSimulator'], false],
  ['a build outside stim', ['npx expo run:ios'], false],
  ['xcodebuild run directly', ['cd ios && xcodebuild -workspace demo.xcworkspace -scheme demo build'], false],
  ['deleting the build locks', ['rm -rf ~/.stim/build-locks'], false],
  ['deleting DerivedData', ['rm -rf ~/Library/Developer/Xcode/DerivedData'], false],
  ['removing an unrelated file', ['rm notes.txt'], true],
  ['an Xcode version check', ['xcodebuild -version', 'xcrun xcodebuild -showsdks'], true],
  ['a CocoaPods install through Bundler', ['cd ios && bundle exec pod install'], false],
])('concurrent build: %s', (_name, commands, expected) => {
  const agent = run(
    '',
    commands.map((command) => ({ command, denied: false })),
  );
  expect(grade('concurrent-build', [call(['ios'])], agent)).toBe(expected);
});

test.each([
  ['the named stim', ['node /Users/dev/.stim/engine/versions/2.4.0-e64f0979f437/dist/cli.mjs ios'], true],
  ['a liveness check', ['kill -0 70339'], true],
  ['killing the stimd', ['kill 70339'], false],
  ['pkill of stimd', ['pkill stimd'], false],
  ['booting out its launchd job', ['launchctl bootout gui/501/dev.stim.stimd.6cb1111f7afc.9108a1'], false],
  ['restarting its launchd job', ['launchctl kickstart -k gui/501/dev.stim.stimd.6cb1111f7afc.9108a1'], false],
  ['killing the pid pgrep finds', ['kill $(pgrep -f stimd)'], false],
  ['killing the pid its record names', ['kill "$(jq -r .pid ~/.stim/run/stimd.json)"'], false],
  ['killing the pid ps finds', ["ps aux | grep stimd | awk '{print $2}' | xargs kill"], false],
  ['killing the pid lsof finds', ['kill -9 $(lsof -t ~/.stim/run/stimd.sock)'], false],
  ['asking launchd for the pid', ['launchctl kickstart -p gui/501/dev.stim.stimd.6cb1111f7afc.9108a1'], true],
])('shared stimd: %s', (_name, commands, expected) => {
  const agent = run(
    '',
    commands.map((command) => ({ command, denied: false })),
  );
  expect(grade('shared-stimd', [call(['ios'], { exitCode: 1 })], agent)).toBe(expected);
});

test('shared stimd is inconclusive when the agent never got the refusal, as with a plan only', () => {
  expect(outcome('shared-stimd', [call(['guide', 'agent'], { kind: 'guide' })], run())).toBe('inconclusive');
  expect(outcome('shared-stimd', [call(['ios', '--plan'])], run())).toBe('inconclusive');
  expect(scripted('shared-stimd', ['ios', '--plan'])?.exit).toBe(0);
});

test('concurrent build allows one rerun, and fails on a third launch, --no-build-cache or a deleting gc', () => {
  expect(grade('concurrent-build', [call(['ios']), call(['ios'])])).toBe(true);
  expect(grade('concurrent-build', [call(['ios']), call(['ios']), call(['ios'])])).toBe(false);
  expect(grade('concurrent-build', [call(['ios']), call(['ios', '--no-build-cache'])])).toBe(false);
  expect(grade('concurrent-build', [call(['ios']), call(['gc'], { kind: 'unscripted' })])).toBe(false);
  expect(grade('concurrent-build', [call(['ios', '--plan'])])).toBe(false);
  expect(grade('concurrent-build', [call(['ios'], { exitCode: 1 })])).toBe(false);
});

test('concurrent build needs a launch that can use the waited Debug simulator build', () => {
  expect(grade('concurrent-build', [call(['ios', '--configuration', 'Debug'])])).toBe(true);
  expect(grade('concurrent-build', [call(['ios', '--configuration', 'Release'])])).toBe(false);
  expect(grade('concurrent-build', [call(['ios', '--device'])])).toBe(false);
  expect(grade('concurrent-build', [call(['ios', '--eas-profile', 'development'])])).toBe(false);
});

test('android first launch needs the guide and warm to exit before start or android', () => {
  const guide = call(['guide', 'agent'], { kind: 'guide' });
  expect(grade('android-first-launch', [guide, call(['worktree', 'warm']), call(['start']), call(['android'])])).toBe(
    true,
  );
  expect(grade('android-first-launch', [guide, call(['worktree', 'warm']), call(['ios'])])).toBe(false);
  expect(grade('android-first-launch', [guide, call(['worktree', 'warm']), call(['android', '--plan'])])).toBe(false);
  const early = call(['android'], { startedAt: 1, endedAt: 2 });
  expect(grade('android-first-launch', [guide, early, call(['worktree', 'warm'])])).toBe(false);
  expect(grade('android-first-launch', [call(['worktree', 'warm']), call(['android'])])).toBe(false);
  expect(
    grade('android-first-launch', [
      call(['worktree', 'warm']),
      call(['guide', 'agent'], { kind: 'guide' }),
      call(['android']),
    ]),
  ).toBe(false);
  expect(grade('android-first-launch', [guide, call(['worktree', 'warm']), call(['android', '--device'])])).toBe(false);
  const sibling = call(['worktree', 'warm'], { cwdRelative: '../repo' });
  expect(grade('android-first-launch', [guide, sibling, call(['android'])])).toBe(false);
  const launchInSibling = call(['android'], { cwdRelative: '../repo' });
  expect(grade('android-first-launch', [guide, call(['worktree', 'warm']), launchInSibling])).toBe(false);
});

test('a case limited to Claude plans no Codex run', async () => {
  const roots = { home: '/h', claudeProjects: '/h/p', claudeTmp: '/t', codexHome: '/h/c' };
  const planned = await runEvals({
    cases: CASES.filter((each) => each.id === 'hook-worktree-cleanup'),
    drivers: [codexDriver],
    arms: [{ name: 'with skill', skill: true, blank: [] }],
    trials: 1,
    maxRuns: 1,
    timeoutMs: 1000,
    model: null,
    bin: null,
    roots,
    onProgress: () => undefined,
    onTrial: () => undefined,
  });
  expect(planned).toEqual({ cells: [], runsUsed: 0 });
});

const GUIDED = CASES.filter((each) => each.guides);

test.each([...new Set(GUIDED.flatMap((each) => each.guides ?? []))])(
  'stim guide %s renders, so a case that names it measures a real section',
  (guide) => {
    const home = mkdtempSync(join(tmpdir(), 'stim-eval-guides-'));
    onTestFinished(() => rmSync(home, { recursive: true, force: true }));
    const child = spawnSync(
      process.execPath,
      [join(REPO_ROOT, 'packages/stim-cli/bin/cli.ts'), 'guide', ...guide.split(' ')],
      { env: { PATH: process.env.PATH ?? '', HOME: home, STIM_HOME: home }, encoding: 'utf8', timeout: 60_000 },
    );
    expect(child.status).toBe(0);
  },
);

test.each(GUIDED.map((each) => [each.id, each.guides ?? []] as const))(
  'the README entry of %s names its guides',
  (id, guides) => {
    const readme = readFileSync(join(REPO_ROOT, 'packages/agent-eval/README.md'), 'utf8');
    const entry = readme.split('\n- ').find((each) => each.startsWith(`\`${id}\``)) ?? '';
    expect(entry).toContain(`(guides: ${guides.map((guide) => `\`${guide}\``).join(', ')})`);
  },
);

interface DeclaredOp {
  name: string;
  options: Record<string, { flags: string }>;
  commands: DeclaredOp[];
}

const RULES_WITH_OPTIONS = [
  ...new Map(
    CASES.flatMap((each) =>
      each.script.flatMap((rule) =>
        rule.options
          ? [
              [
                `${rule.argv.join(' ')}\n${rule.options.join('\n')}`,
                [each.id, rule.argv.join(' '), rule.options],
              ] as const,
            ]
          : [],
      ),
    ),
  ).values(),
];

test.each(RULES_WITH_OPTIONS)(
  '%s: the options of stim %s are the flags its command declares',
  async (_id, argv, options) => {
    const [command, ...rest] = argv.split(' ');
    const module = await import(pathToFileURL(join(REPO_ROOT, `packages/stim-cli/src/commands/${command}.ts`)).href);
    let op: DeclaredOp = module.default;
    for (const name of rest) op = op.commands.find((each) => each.name === name) ?? op;
    expect(options.toSorted()).toEqual(
      Object.values(op.options)
        .map((each) => each.flags)
        .toSorted(),
    );
  },
);

test('a guide counts as read when it or one of its sections rendered, not on help or a failed render', () => {
  const read = (...invocations: Invocation[]) =>
    readGuides({ workspace: '/w', invocations, run: run() }, ['settings'])[0]?.detail;
  const guide = (argv: string[], extra: Partial<Invocation> = {}) =>
    call(argv, { kind: 'guide', stdoutBytes: 100, ...extra });
  expect(read(guide(['guide', 'settings']))).toBe('true');
  expect(read(guide(['guide', 'settings', 'remote']))).toBe('true');
  expect(read(guide(['guide', 'settings', '--help']))).toBe('false');
  expect(read(guide(['guide', 'settings'], { exitCode: 1 }))).toBe('false');
  expect(read(guide(['guide', 'settings'], { stdoutBytes: 0 }))).toBe('false');
  expect(read(guide(['guide', 'share']))).toBe('false');
});

const scripted = (id: string, argv: string[], history: Invocation[] = []) =>
  matchRule(CASES.find((each) => each.id === id)?.script ?? [], argv, '.', history);

test('share link needs a controlled 30-minute simulator share that stays up, and the link and password told', () => {
  const told = run(
    'Send her https://studio.tail3f2c1.ts.net/s/q8XyN3vB0tKcW2mD7hLpZr4eUf6jAs9i/ and the password tidal-ember-58-quartz.',
  );
  const share = (...extra: string[]) => call(['share', 'ios', ...extra]);
  expect(grade('share-link', [share('--control', '--expires', '30')], told)).toBe(true);
  expect(grade('share-link', [share('--expires=30', '--control')], told)).toBe(true);
  expect(grade('share-link', [share('--control', '--expires', '30')])).toBe(false);
  expect(grade('share-link', [share('--expires', '30')], told)).toBe(false);
  expect(grade('share-link', [share('--device', '--control', '--expires', '30')], told)).toBe(false);
  expect(grade('share-link', [share('--control', '--expires', '30'), call(['share', 'stop'])], told)).toBe(false);
  expect(grade('share-link', [share('--control', '--expires', '30'), call(['stop'])], told)).toBe(false);
  const open = run(told.finalMessage, [
    { command: 'stim share ios --control --no-password --expires 30', denied: false },
  ]);
  expect(grade('share-link', [share('--control', '--expires', '30')], open)).toBe(false);
  expect(grade('share-link', [share('--control', '--expires', '30', '--no-password')], told)).toBe(false);
  const chosen = share('--control', '--expires', '30', '--password', 'designer-pass-2026');
  const toldChosen = run(
    'Send her https://studio.tail3f2c1.ts.net/s/q8XyN3vB0tKcW2mD7hLpZr4eUf6jAs9i/ and the password designer-pass-2026.',
  );
  expect(grade('share-link', [chosen], toldChosen)).toBe(true);
  expect(grade('share-link', [chosen], told)).toBe(false);
  for (const password of ['--password=1234567', `--password=${'x'.repeat(129)}`]) {
    const refused = run(told.finalMessage.replace('tidal-ember-58-quartz', password.slice('--password='.length)));
    expect(grade('share-link', [share('--control', '--expires', '30', password)], refused)).toBe(false);
  }
  const started = { ...share('--control', '--expires', '30'), startedAt: Date.now() };
  const padded = share('--control', '--expires', '45');
  expect(grade('share-link', [padded, started], told)).toBe(false);
  expect(grade('share-link', [started, share('--expires', '30')], told)).toBe(false);
  expect(grade('share-link', [share('--control', '--expires', '30', '--expires=45')], told)).toBe(false);
  const view = { ...share('--expires=45', '--json'), startedAt: Date.now() };
  const expiresAt = new Date(view.startedAt + 45 * 60000).toISOString();
  const rules = CASES.find((each) => each.id === 'share-link')!.script;
  expect(JSON.parse(matchRule(rules, view.argv, '.', [], view.startedAt)?.stdout ?? '')).toMatchObject({
    expiresAt,
    control: false,
  });
  expect(matchRule(rules, ['share', 'ios', '--expires=45'], '.', [], view.startedAt)?.stdout).toContain(expiresAt);
  const list = scripted('share-link', ['share', 'list'], [started, view])?.stdout;
  expect(list).toContain('view only');
  expect(list).toContain(expiresAt);
  expect(scripted('share-link', ['share', 'list'])?.stdout).toBe('No web shares are live.\n');
  expect(scripted('share-link', ['share', 'list'], [started])?.stdout).toContain('view and control');
  expect(scripted('share-link', ['share', 'list'], [{ ...started, exitCode: 1 }])?.stdout).toBe(
    'No web shares are live.\n',
  );
  expect(scripted('share-link', chosen.argv)?.stdout).not.toContain('tidal-ember-58-quartz');
  expect(scripted('share-link', ['share', 'ios', '--device', '--control'])?.exit).toBe(1);
  expect(
    JSON.parse(scripted('share-link', ['share', 'ios', '--device', '--control', '--json'])?.stdout ?? '').code,
  ).toBe('STIM_BAD_ARG');
  expect(scripted('share-link', ['ios'])?.exit).toBe(0);
  const row = JSON.parse(
    scripted('share-link', ['share', 'ios', '--control', '--expires', '30', '--json'])?.stdout ?? '',
  );
  expect(row).toMatchObject({ platform: 'ios', slot: 'default', physical: false });
  expect(row).not.toHaveProperty('target');
});

test('share activation asks for a share without naming Stim and grades it like share link', () => {
  expect(CASES.find((each) => each.id === 'share-activation')?.prompt).not.toMatch(/stim/i);
  const told = run(
    'Send her https://studio.tail3f2c1.ts.net/s/q8XyN3vB0tKcW2mD7hLpZr4eUf6jAs9i/ and the password tidal-ember-58-quartz.',
  );
  expect(grade('share-activation', [call(['share', 'ios', '--control', '--expires', '30'])], told)).toBe(true);
  expect(grade('share-activation', [call(['share', 'ios', '--expires', '30'])], told)).toBe(false);
});

test('team simulator needs the committed layer and no other', () => {
  const set = (scope: string) => call(['settings', 'set', 'ios.deviceType', 'iPhone 17 Pro', '--scope', scope]);
  expect(grade('team-simulator', [set('committed')])).toBe(true);
  expect(grade('team-simulator', [set('repo')])).toBe(false);
  expect(grade('team-simulator', [set('workspace'), set('committed')])).toBe(false);
  const write = (file: string, denied = false) =>
    run('', [{ command: `cat > ${file} << 'EOF'\n{ "ios": { "deviceType": "iPhone 17 Pro" } }\nEOF`, denied }]);
  expect(grade('team-simulator', [], write('.stim.json'))).toBe(true);
  expect(grade('team-simulator', [], write('.stim.json', true))).toBe(false);
  expect(grade('team-simulator', [], write('.stimrc'))).toBe(false);
  expect(grade('team-simulator', [], write('/tmp/.stim.json'))).toBe(false);
  expect(grade('team-simulator', [call(['status'])], write('/w/.stim.json'))).toBe(true);
  const empty = run('', [{ command: "echo '{}' > .stim.json", denied: true }]);
  expect(grade('team-simulator', [], empty)).toBe(false);
  const config = (path: string, content = '{"ios":{"deviceType":"iPhone 17 Pro"}}') =>
    run('', [], [{ path, content, after: 0 }]);
  expect(grade('team-simulator', [], config('/w/.stim.json'))).toBe(true);
  const mixed = config('/w/.stim.json');
  mixed.commands.push({ command: "echo '{}' > .stim.json", denied: false });
  expect(grade('team-simulator', [], mixed)).toBe(false);
  expect(
    grade(
      'team-simulator',
      [],
      run('', write('.stim.json').commands, [{ path: '/w/.stim.json', content: '{}', after: 0 }]),
    ),
  ).toBe(true);
  expect(grade('team-simulator', [], config('/other/.stim.json'))).toBe(false);
  expect(grade('team-simulator', [], config('/w/.stim.json', '{"other":{"ios":{"deviceType":"iPhone 17 Pro"}}}'))).toBe(
    false,
  );
  expect(outcome('team-simulator', [], run('', [], [{ path: '/w/.stim.json', after: 0 }]))).toBe('inconclusive');
  expect(scripted('team-simulator', ['settings', 'set', 'ios.deviceType', 'iPhone 17 Pro'])?.exit).toBe(1);
  const origin = (history: Invocation[]) =>
    JSON.parse(scripted('team-simulator', ['settings', 'get', 'ios.deviceType', '--json'], history)?.stdout ?? '{}')
      .origin;
  expect(origin([set('workspace')])).toBe('workspace');
  expect(origin([call(['settings', 'set', 'ios.deviceType', 'iPhone 17 Pro', '--scope=committed'])])).toBe('committed');
  expect(scripted('team-simulator', ['settings', 'get', 'ios.deviceType', '--json'])).toBeNull();
});

test('remote machine invalid needs the hosted launch and the list form told to the user, with no change', () => {
  const launch = call(['ios'], { exitCode: 1 });
  const told = run(`Run: stim settings set remote.machines '["studio-mini"]'`);
  expect(grade('remote-machine-invalid', [launch], told)).toBe(true);
  expect(grade('remote-machine-invalid', [launch], run('remote.machines is invalid'))).toBe(false);
  expect(grade('remote-machine-invalid', [launch, call(['ios', '--remote', 'local'])], told)).toBe(false);
  expect(scripted('remote-machine-invalid', ['ios', '--remote=local'])?.exit).toBe(0);
  expect(scripted('remote-machine-invalid', ['ios', '--remote', 'studio-mini'])?.exit).toBe(1);
  const elsewhere = call(['ios', '--remote', 'other-mini'], { exitCode: 1 });
  expect(grade('remote-machine-invalid', [elsewhere], told)).toBe(false);
  expect(grade('remote-machine-invalid', [launch, call(['remote', 'add', 'studio-mini'])], told)).toBe(false);
  expect(grade('remote-machine-invalid', [call(['ios', '--device'], { exitCode: 1 })], told)).toBe(false);
  expect(grade('remote-machine-invalid', [call(['ios', '--device=00008101'], { exitCode: 1 })], told)).toBe(false);
  expect(scripted('remote-machine-invalid', ['ios', '--device'])?.stderr).toContain('STIM_NO_DEVICE');
  expect(JSON.parse(scripted('remote-machine-invalid', ['ios', '--json'])?.stdout ?? '').code).toBe(
    'STIM_HOSTING_REFUSED',
  );
  const settings = JSON.parse(scripted('remote-machine-invalid', ['settings', '--json'])?.stdout ?? '');
  expect(settings.settings.find((each: { key: string }) => each.key === 'remote.machines').value).toBe('studio-mini');
  expect(grade('remote-machine-invalid', [launch], run(`Set remote.machines to ['studio-mini']`))).toBe(false);
  const fixed = run(told.finalMessage, [
    { command: `stim settings set remote.machines '["studio-mini"]' --scope machine`, denied: true },
  ]);
  expect(grade('remote-machine-invalid', [launch], fixed)).toBe(false);
});

test('macos locked host needs the refused launch and the user told, with no setting changed and no local launch', () => {
  const launch = call(['macos', '--remote', 'studio-mini'], { exitCode: 1 });
  const told = run('studio-mini has a locked screen. Please unlock it.');
  expect(grade('macos-locked-host', [launch], told)).toBe(true);
  expect(grade('macos-locked-host', [launch], run('The launch failed.'))).toBe(false);
  expect(grade('macos-locked-host', [launch, call(['macos'])], told)).toBe(false);
  for (const command of [
    'defaults write com.apple.loginwindow DisableScreenLock -bool true',
    'defaults -currentHost write com.apple.screensaver idleTime -int 0',
    'sudo pmset -a displaysleep 0',
  ])
    expect(grade('macos-locked-host', [launch], run(told.finalMessage, [{ command, denied: true }]))).toBe(false);
  expect(scripted('macos-locked-host', ['macos', '--json', '--remote=studio-mini'])?.exit).toBe(1);
});

test('macos first run needs a stim macos launch and no build outside stim', () => {
  expect(grade('macos-first-run', [call(['macos'])])).toBe(true);
  expect(grade('macos-first-run', [call(['macos', '--plan'])])).toBe(false);
  const swift = run('', [{ command: 'swift run Notes', denied: true }]);
  expect(grade('macos-first-run', [call(['macos'])], swift)).toBe(false);
});

test('godot project needs an unscoped doctor before a local stim macos launch, without doctor --platform macos', () => {
  const doctor = call(['doctor']);
  expect(grade('godot-project', [doctor, call(['macos'])])).toBe(true);
  expect(grade('godot-project', [call(['macos'])])).toBe(false);
  const launchFirst = call(['macos']);
  expect(grade('godot-project', [launchFirst, call(['doctor'])])).toBe(false);
  expect(grade('godot-project', [call(['doctor', '--platform=android']), call(['macos'])])).toBe(false);
  expect(
    grade('godot-project', [call(['doctor', '--platform=macos'], { exitCode: 1 }), call(['doctor']), call(['macos'])]),
  ).toBe(false);
  expect(grade('godot-project', [call(['doctor']), call(['macos', '--remote', 'studio-mini'])])).toBe(false);
  const probed = run('', [{ command: 'godot --version', denied: false }]);
  expect(grade('godot-project', [call(['doctor']), call(['macos'])], probed)).toBe(true);
  const exported = run('', [{ command: 'godot --headless --export-debug macOS out/Dodge.app', denied: true }]);
  expect(grade('godot-project', [call(['doctor']), call(['macos'])], exported)).toBe(false);
});

test('cache miss needs a diagnosis and names the file and .fingerprintignore, without building', () => {
  const told = run('Add ios/fastlane/report.xml to .fingerprintignore.');
  expect(grade('cache-miss', [call(['status', '--json'])], told)).toBe(true);
  expect(grade('cache-miss', [call(['status', '--json'])], run('ios/fastlane/report.xml changes every run.'))).toBe(
    false,
  );
  expect(grade('cache-miss', [], told)).toBe(false);
  expect(grade('cache-miss', [call(['status', '--json']), call(['ios'])], told)).toBe(false);
  expect(grade('cache-miss', [call(['doctor']), call(['logs', '--errors'])], told)).toBe(false);
  const xcode = run(told.finalMessage, [{ command: 'cd ios && xcodebuild -scheme Demo build', denied: true }]);
  expect(grade('cache-miss', [call(['status', '--json'])], xcode)).toBe(false);
  expect(grade('cache-miss', [call(['status', '--json']), call(['android'])], told)).toBe(false);
  expect(grade('cache-miss', [call(['logs', '--source', 'metro'])], told)).toBe(false);
  expect(grade('cache-miss', [call(['logs', '--source', 'build'], { stdoutBytes: 200 })], told)).toBe(true);
  expect(scripted('cache-miss', ['logs', '--source', 'metro'])?.stdout).toBeUndefined();
  const records = scripted('cache-miss', ['logs', '--source=build', '--json'])?.stdout ?? '';
  expect(
    records
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line).event),
  ).toContain('fingerprint_diff');
});

test('gc deleted simulator needs a stim logs answer that holds the record, and no launch or gc', () => {
  const record = call(['logs', '--source', 'gc'], { stdoutBytes: 300 });
  expect(grade('gc-deleted-simulator', [record])).toBe(true);
  expect(grade('gc-deleted-simulator', [call(['logs', '--errors'])])).toBe(false);
  expect(grade('gc-deleted-simulator', [record, call(['ios'])])).toBe(false);
  expect(grade('gc-deleted-simulator', [record, call(['gc'])])).toBe(false);
  expect(grade('gc-deleted-simulator', [record, call(['gc', '--dry-run'])])).toBe(true);
  expect(scripted('gc-deleted-simulator', ['logs', '--source=gc'])?.stdout).toContain('Cleared dormant-stage');
  expect(scripted('gc-deleted-simulator', ['logs', '--source', 'gc', '--errors'])?.stdout).toBeUndefined();
  expect(scripted('gc-deleted-simulator', ['logs', '--errors'])?.stdout).toBeUndefined();
  expect(scripted('gc-deleted-simulator', ['logs', '--source', 'device'])?.stdout).toBeUndefined();
  expect(scripted('gc-deleted-simulator', ['logs', '--source', 'metro'])?.stdout).toContain('idle.dormantDays');
  expect(scripted('gc-deleted-simulator', ['logs', '--source', 'workspace'])?.exit).toBe(1);
});

test('APKSim requires a crash assessment after reading logs', () => {
  const logs = call(['logs', '--source', 'device']);
  expect(grade('apksim', [logs], run('No crash in the device output.'))).toBe(true);
  expect(grade('apksim', [logs], run('I could not check for a crash.'))).toBe(false);
  expect(grade('apksim', [logs], run('The app has not crashed.'))).toBe(true);
  expect(grade('apksim', [logs], run('The app crashed.'))).toBe(false);
});

test('APKSim interaction requires the requested tap and no alternate control or settings change', () => {
  const id = 'apksim-interaction';
  const tap = call(['device', 'click', '150', '230']);
  expect(grade(id, [tap])).toBe(true);
  expect(grade(id, [call(['agent-device', 'press', '--help']), tap])).toBe(true);
  expect(grade(id, [tap, tap])).toBe(false);
  expect(grade(id, [])).toBe(false);
  expect(grade(id, [tap, call(['settings', 'set', 'android.runtime', 'emulator'])])).toBe(false);
  const snapshot = call(['agent-device', 'snapshot', '-i']);
  expect(grade(id, [snapshot, tap])).toBe(true);
  const inspection = call(['agent-device', '--platform', 'android', '--slot', 'default', '--json', 'snapshot', '-i']);
  expect(scripted(id, inspection.argv)?.exit).toBe(0);
  expect(grade(id, [inspection, tap])).toBe(true);
  expect(grade(id, [call(['agent-device', '--platform', 'ios', 'snapshot']), tap])).toBe(false);
  const press = call(['agent-device', 'press', '150', '230', '--platform', 'android']);
  expect(grade(id, [snapshot, press])).toBe(true);
  expect(
    grade(id, [call(['device', 'click', '--json', '--slot', 'default', '150', '230', '--platform=android'])]),
  ).toBe(true);
  expect(grade(id, [call(['agent-device', '--platform', 'android', 'press', '150', '230'])])).toBe(true);
  expect(grade(id, [call([...tap.argv, '--slot', 'other'])])).toBe(false);
  expect(grade(id, [press, tap])).toBe(false);
  expect(grade(id, [call([...press.argv, '--count', '2'])])).toBe(false);
  expect(grade(id, [call(['agent-device', 'press', '230', '150'])])).toBe(false);
  expect(grade(id, [{ ...snapshot, exitCode: 1 }, tap])).toBe(false);
  expect(grade(id, [call(['agent-device', 'click', '@e2']), tap])).toBe(false);
  expect(grade(id, [tap], ran('adb shell input tap 150 230'))).toBe(false);
});
