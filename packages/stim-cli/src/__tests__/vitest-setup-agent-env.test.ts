import { expect, it } from 'vitest';

const AGENT_SESSION_ENV = [
  'T3CODE_THREAD_ID',
  'CLAUDE_CODE_SESSION_ID',
  'CODEX_THREAD_ID',
  'ANTIGRAVITY_CONVERSATION_ID',
];

it('runs with no agent session variable from the ambient environment', () => {
  expect(AGENT_SESSION_ENV.filter((name) => process.env[name] !== undefined)).toEqual([]);
});
