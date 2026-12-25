import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { parseClaude } from '../drivers/claude.ts';
import { parseCodex } from '../drivers/codex.ts';

const fixture = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

test('a recorded Claude run reports the isolation the agent saw, its Skill call and the denied Bash attempts', () => {
  const run = parseClaude(fixture('claude-denied.jsonl'));
  expect(run.isolation).toEqual({ skills: ['stim', 'design', 'doctor'], mcpServers: [], plugins: [] });
  expect(run.skills).toEqual(['stim']);
  expect(run.commands).toEqual([
    { command: 'npx stim guide agent', denied: true },
    { command: 'npx stim guide agent', denied: true },
  ]);
  expect(run.turns).toBe(5);
  expect(run.costUsd).toBeCloseTo(0.0146092);
  expect(run.tokens.input + run.tokens.output).toBe(44666);
  expect(run.error).toBeNull();
});

test('Claude marks Bash accepted without a hook decision invalid', () => {
  const transcript = (source: string) =>
    [
      {
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id: 'a', name: 'Bash', input: { command: 'ls' } }] },
      },
      {
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 'a' }] },
        tool_result_meta: [{ id: 'a', permission_decision: { decision: 'accept', source } }],
      },
      { type: 'result', subtype: 'success' },
    ]
      .map((event) => JSON.stringify(event))
      .join('\n');
  expect(parseClaude(transcript('config')).error).toMatch(/hook/);
  expect(parseClaude(transcript('hook')).error).toBeNull();
});

test('a recorded Claude run that finished reports its shell commands in order and the cache-inclusive input tokens', () => {
  const run = parseClaude(fixture('claude-first-launch.jsonl'));
  expect(run.commands.map((each) => each.command)).toEqual([
    'stim guide agent',
    'ls -la',
    'stim guide agent react-native',
    'stim start',
    'stim ios',
  ]);
  expect(run.commands.some((each) => each.denied)).toBe(false);
  expect(run.tokens).toEqual({ input: 76 + 7834 + 114485, output: 1811, cached: 114485 });
  expect(run.turns).toBe(10);
});

test('a Claude run reports each ExitWorktree call after the shell commands before it, whether it failed and its result text', () => {
  const use = (id: string, name: string, input: object) =>
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
  const result = (id: string, isError: boolean, content: unknown) =>
    JSON.stringify({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: isError, content }] },
    });
  const removed = 'Exited and removed worktree at /w. Session is now back in /r.';
  const transcript = [
    use('a', 'Bash', { command: 'git restore App.tsx' }),
    result('a', false, ''),
    use('b', 'ExitWorktree', { action: 'remove' }),
    result('b', true, 'x'),
    use('c', 'ExitWorktree', { action: 'remove', discard_changes: true }),
    result('c', false, [{ type: 'text', text: removed }]),
  ].join('\n');
  expect(parseClaude(transcript).worktreeExits).toEqual([
    { action: 'remove', discardChanges: false, failed: true, result: 'x', after: 1 },
    { action: 'remove', discardChanges: true, failed: false, result: removed, after: 1 },
  ]);
});

test('a Claude run keeps the path of each Edit and Write call and drops one whose result is an error', () => {
  const use = (id: string, name: string, input: object) =>
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } });
  const failed = (id: string) =>
    JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: true }] } });
  const transcript = [
    use('a', 'Write', { file_path: '/w/.stim.json', content: '{}\n' }),
    use('b', 'Edit', { file_path: '/w/App.tsx', old_string: 'a', new_string: 'b' }),
    use('c', 'Edit', { file_path: '/w/App.tsx', old_string: 'x', new_string: 'y' }),
    failed('c'),
  ].join('\n');
  expect(parseClaude(transcript).edits).toEqual([
    { path: '/w/.stim.json', content: '{}\n', after: 0 },
    { path: '/w/App.tsx', after: 0 },
  ]);
});

test('a Claude transcript cut off before its result is an error, not a zero-turn pass', () => {
  const cut = fixture('claude-denied.jsonl').split('\n').slice(0, 3).join('\n');
  expect(parseClaude(cut).error).toMatch(/no result event/);
});

test('a recorded Codex run unwraps the shell, finds the skill read and sums usage', () => {
  const run = parseCodex(fixture('codex-first-launch.jsonl'));
  expect(run.commands.map((each) => each.command)).toContain('stim worktree warm');
  expect(run.skills).toEqual(['stim']);
  expect(run.tokens).toEqual({ input: 143191, output: 468, cached: 103296 });
  expect(run.turns).toBe(13);
  expect(run.finalMessage).toMatch(/^Launched/);
  expect(run.error).toBeNull();
});

test('a Codex transcript without turn.completed is an error', () => {
  const cut = fixture('codex-first-launch.jsonl').split('\n').slice(0, 6).join('\n');
  expect(parseCodex(cut).error).toMatch(/no turn.completed/);
});

test('a Codex file change is recorded once, when it completes, with the commands that ran before it', () => {
  const item = (fields: object) => JSON.stringify({ type: 'item.completed', item: fields });
  const change = { type: 'file_change', changes: [{ path: '/w/App.tsx', kind: 'update' }] };
  const transcript = [
    item({ type: 'command_execution', command: 'stim ios', aggregated_output: '' }),
    JSON.stringify({ type: 'item.started', item: { ...change, status: 'in_progress' } }),
    item({ ...change, status: 'completed' }),
    item({ type: 'command_execution', command: 'stim reload ios', aggregated_output: '' }),
    JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }),
  ].join('\n');
  expect(parseCodex(transcript).edits).toEqual([{ path: '/w/App.tsx', after: 1 }]);
});
