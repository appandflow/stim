import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { agentSessionsCacheFile, readWorkspaceState, type EnvironmentState } from '@stim-cli/core/state';
import {
  agentFromEnv,
  attributeAgentSessions,
  discoverAgentSessions,
  discoverAgentSessionSnapshot,
  parseAntigravityConversations,
  parseClaudeSession,
  parseCodexThreads,
  parseT3State,
  reconcileAgentSessions,
} from '../agent-sessions.ts';
import { applyStatusMeasures } from '../status-measures.ts';
import { recordWorkspaceUse } from '../workspace/workspace-state.ts';

const CLAUDE = JSON.parse(
  readFileSync(new URL('./fixtures/agent-sessions/claude-session.json', import.meta.url), 'utf-8'),
) as Record<string, unknown>;
const CODEX = JSON.parse(
  readFileSync(new URL('./fixtures/agent-sessions/codex-threads.json', import.meta.url), 'utf-8'),
) as Record<string, unknown>[];
const APPS = { claude: true, codex: true, t3: true };
const NO_APPS = { claude: false, codex: false, t3: false };

let home: string;

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'stim-agent-sessions-')));
  process.env.STIM_HOME = join(home, 'stim');
});

afterEach(() => {
  delete process.env.STIM_HOME;
  rmSync(home, { recursive: true, force: true });
});

test('a Claude Code session file gives its id, cwd, name and times, a desktop link only for a desktop session, and a web link only with Remote Control', () => {
  expect(parseClaudeSession(CLAUDE, APPS)).toEqual({
    tool: 'claude-code',
    sessionId: '0dc300cd-42a3-4758-8d35-79edf2904001',
    cwd: '/Users/dev/stim',
    title: 'Stim desktop app concept',
    startedAt: '2026-09-25T14:31:47.440Z',
    lastActiveAt: '2026-09-28T12:41:03.886Z',
    pid: 20606,
    openUrl: 'claude://code/continue?session=local_bb7da4e5-d1f7-4ba4-b2aa-8dd8021e39a7',
    webUrl: 'https://claude.ai/code/session_016mNVcEGnttEVda1aDtiDUK',
  });
  expect(parseClaudeSession(CLAUDE, NO_APPS)).not.toHaveProperty('openUrl');
  expect(parseClaudeSession(CLAUDE, NO_APPS)?.webUrl).toBe('https://claude.ai/code/session_016mNVcEGnttEVda1aDtiDUK');
  expect(parseClaudeSession({ ...CLAUDE, hostSessionId: undefined }, APPS)).not.toHaveProperty('openUrl');
  for (const bridgeSessionId of [undefined, null, 'local_bb7da4e5', 'session_a/../b', 42]) {
    expect(parseClaudeSession({ ...CLAUDE, bridgeSessionId }, APPS)).not.toHaveProperty('webUrl');
  }
  expect(parseClaudeSession({ ...CLAUDE, name: 'a\nb\tc'.padEnd(300, 'x') }, APPS)?.title).toBe(
    `a b c${'x'.repeat(112)}...`,
  );
  for (const broken of [{ pid: undefined }, { sessionId: 'a b' }, { cwd: 'relative/dir' }]) {
    expect(parseClaudeSession({ ...CLAUDE, ...broken }, APPS)).toBeNull();
  }
  expect(parseClaudeSession('not json', APPS)).toBeNull();
});

test('Codex threads use the short name, never the first prompt, and leave out subagent threads', () => {
  const rows = CODEX.map((row) => Object.assign({ title: 'the whole first prompt' }, row));
  expect(parseCodexThreads(rows, APPS)).toEqual([
    {
      tool: 'codex',
      sessionId: '01a0e5e1-d61b-73e0-b06f-48616fa98d92',
      cwd: '/Users/dev/stim-1743',
      title: 'Add agent sessions to status',
      startedAt: '2026-09-28T01:46:40.000Z',
      lastActiveAt: '2026-09-28T04:54:23.728Z',
      openUrl: 'codex://threads/01a0e5e1-d61b-73e0-b06f-48616fa98d92',
    },
    {
      tool: 'codex',
      sessionId: '01a0e5e3-0000-7000-8000-000000000002',
      cwd: '/Users/dev/other',
      startedAt: '2026-09-28T04:16:40.000Z',
      lastActiveAt: '2026-09-28T04:25:00.000Z',
      openUrl: 'codex://threads/01a0e5e3-0000-7000-8000-000000000002',
    },
  ]);
  expect(parseCodexThreads(rows, NO_APPS).some((session) => session.openUrl)).toBe(false);
  expect(parseCodexThreads({ rows }, APPS)).toEqual([]);
});

test('discovery keeps Claude sessions whose process runs (a recycled pid is caught on macOS) and recent Codex threads', async () => {
  expect(await discoverAgentSessions({ home, apps: NO_APPS })).toEqual([]);

  const project = join(home, 'project');
  mkdirSync(project);
  const sessions = join(home, '.claude', 'sessions');
  mkdirSync(sessions, { recursive: true });
  const now = Date.now();
  const write = (name: string, patch: Record<string, unknown>) =>
    writeFileSync(join(sessions, name), JSON.stringify({ ...CLAUDE, cwd: project, ...patch }));
  write('live.json', { pid: process.pid, sessionId: 'live', startedAt: now });
  write('exited.json', { pid: 4_194_000, sessionId: 'exited', startedAt: now });
  if (process.platform === 'darwin') {
    write('recycled.json', { pid: process.pid, sessionId: 'recycled', startedAt: now - 30 * 86_400_000 });
  }
  writeFileSync(join(sessions, 'torn.json'), '{"pid": 1');

  const codexHome = join(home, '.codex');
  mkdirSync(codexHome);
  const { DatabaseSync } = await import('node:sqlite');
  for (const [name, updatedAt] of [
    ['state_4.sqlite', now],
    ['state_5.sqlite', now - 60 * 60_000],
  ] as const) {
    const db = new DatabaseSync(join(codexHome, name));
    db.exec(
      'CREATE TABLE threads (id TEXT, cwd TEXT, title TEXT, name TEXT, source TEXT, archived INTEGER, created_at_ms INTEGER, updated_at_ms INTEGER)',
    );
    db.prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, 0, ?, ?)').run(
      name,
      project,
      'prompt',
      'thread',
      'cli',
      updatedAt,
      updatedAt,
    );
    db.close();
  }

  const found = await discoverAgentSessions({ home, codexHome, apps: NO_APPS, now });
  expect(found.map(({ tool, sessionId, cwd }) => ({ tool, sessionId, cwd }))).toEqual([
    { tool: 'claude-code', sessionId: 'live', cwd: project },
  ]);

  const db = new DatabaseSync(join(codexHome, 'state_5.sqlite'));
  db.prepare('UPDATE threads SET updated_at_ms = ?').run(now);
  db.close();
  const withCodex = await discoverAgentSessions({ home, codexHome, apps: NO_APPS, now });
  expect(withCodex.map(({ tool, sessionId, title }) => ({ tool, sessionId, title }))).toEqual([
    { tool: 'claude-code', sessionId: 'live', title: 'Stim desktop app concept' },
    { tool: 'codex', sessionId: 'state_5.sqlite', title: 'thread' },
  ]);
});

test('a workspace shows the session that ran its last command, with the running session details when found', () => {
  const now = Date.parse('2026-09-28T12:00:00.000Z');
  const recorded = {
    tool: 'claude-code' as const,
    sessionId: 'parent',
    cwd: '/work/w1',
    lastActiveAt: '2026-09-28T11:59:00.000Z',
  };
  const running = { ...recorded, cwd: '/repo', title: 'Parent', lastActiveAt: '2026-09-28T11:00:00.000Z' };
  const workspace = { path: '/work/w1', root: '/work/w1', recorded };
  expect(attributeAgentSessions([workspace], [running], now)).toEqual([
    [{ ...running, lastActiveAt: recorded.lastActiveAt }],
  ]);
  expect(attributeAgentSessions([workspace], [], now)).toEqual([[recorded]]);
  expect(attributeAgentSessions([workspace], [], now + 31 * 60_000)).toEqual([[]]);
});

test('a Stim command records the agent session of its shell, and status reads it with the cached sessions', () => {
  const project = join(home, 'project');
  mkdirSync(project);
  const environment = (): EnvironmentState => ({ path: project, live: false, memoryMb: 0, warnings: [], issues: [] });

  recordWorkspaceUse(project, new Date(), { CLAUDE_CODE_SESSION_ID: 'from-shell' });
  expect(readWorkspaceState(project)?.agentSession).toMatchObject({ tool: 'claude-code', sessionId: 'from-shell' });
  const cached = {
    tool: 'claude-code',
    sessionId: 'thread-1',
    cwd: join(project, 'src'),
    lastActiveAt: '2026-09-28T00:00:00Z',
    webUrl: 'https://claude.ai/code/session_01abc',
  };
  mkdirSync(join(home, 'stim'), { recursive: true });
  const cache = (discoveredAt: string) =>
    writeFileSync(agentSessionsCacheFile(), JSON.stringify({ discoveredAt, sessions: [cached, { tool: 'other' }] }));

  cache(new Date().toISOString());
  const fresh = environment();
  applyStatusMeasures([fresh], []);
  expect(fresh.agents?.map((agent) => agent.sessionId)).toEqual(['from-shell', 'thread-1']);
  expect(fresh.agents?.[1]?.webUrl).toBe(cached.webUrl);

  cache(new Date(Date.now() - 3 * 60_000).toISOString());
  recordWorkspaceUse(project, new Date(), {});
  const stale = environment();
  applyStatusMeasures([stale], []);
  expect(stale.agents?.map((agent) => agent.sessionId)).toEqual(['from-shell']);
});

test('agentFromEnv prefers T3CODE_THREAD_ID over underlying providers and accepts delegated thread ids and Antigravity', () => {
  const delegatedId =
    'thread:delegated-task:command%3Amcp%3A60e3e76c-77f9-44bc-a3b5-d5f529d5e6e2%3Adelegate-task%3Astim-7296-review-codex';
  expect(
    agentFromEnv({
      T3CODE_THREAD_ID: delegatedId,
      CLAUDE_CODE_SESSION_ID: 'claude-1',
      CODEX_THREAD_ID: 'codex-1',
      ANTIGRAVITY_CONVERSATION_ID: 'ag-1',
    }),
  ).toEqual({ tool: 't3-code', sessionId: delegatedId });
  expect(agentFromEnv({ ANTIGRAVITY_CONVERSATION_ID: 'dfcb4981-24c0-4b7d-89a5-ca2312ef1f75' })).toEqual({
    tool: 'antigravity',
    sessionId: 'dfcb4981-24c0-4b7d-89a5-ca2312ef1f75',
  });
  expect(agentFromEnv({ T3CODE_THREAD_ID: 'bad/id', CODEX_THREAD_ID: 'codex-2' })).toEqual({
    tool: 'codex',
    sessionId: 'codex-2',
  });
});

test('T3 Code parser emits verified titles only, supports worktree subagents, validates env ids, and maps provider owners', () => {
  const now = Date.parse('2026-12-10T15:30:00.000Z');
  const delegatedId = 'thread:delegated-task:command%3Amcp%3A123%3Aworker';
  const parsed = parseT3State(
    {
      threads: [
        {
          thread_id: '33ada382-94c9-4921-bd80-708d87251ae6',
          title: 'Add T3 attribution',
          title_renamed: 1,
          title_regen_status: null,
          created_at: '2026-12-10T14:00:00.000Z',
          updated_at: '2026-12-10T15:25:00.000Z',
          worktree_path: null,
          relationship: null,
          workspace_root: '/Users/dev/stim',
        },
        {
          thread_id: delegatedId,
          title: 'Worktree worker',
          title_renamed: 0,
          title_regen_status: 'renamed',
          created_at: '2026-12-10T15:10:00.000Z',
          updated_at: '2026-12-10T15:28:00.000Z',
          worktree_path: '/Users/dev/stim-wt',
          relationship: 'subagent',
          workspace_root: '/Users/dev/stim',
        },
        {
          thread_id: 'unverified-prompt-thread',
          title: 'first line of raw user prompt',
          title_renamed: 0,
          title_regen_status: null,
          created_at: '2026-12-10T15:12:00.000Z',
          updated_at: '2026-12-10T15:27:00.000Z',
          worktree_path: null,
          relationship: null,
          workspace_root: '/Users/dev/stim',
        },
        {
          thread_id: 'thread:delegated-task:no-wt',
          title: 'In-place subagent',
          title_renamed: 1,
          created_at: '2026-12-10T15:10:00.000Z',
          updated_at: '2026-12-10T15:29:00.000Z',
          worktree_path: null,
          relationship: 'subagent',
          workspace_root: '/Users/dev/stim',
        },
        {
          thread_id: 'stale-thread',
          title: 'Stale',
          title_renamed: 1,
          created_at: '2026-12-10T10:00:00.000Z',
          updated_at: '2026-12-10T14:00:00.000Z',
          worktree_path: null,
          relationship: null,
          workspace_root: '/Users/dev/stim',
        },
      ],
      providerLinks: [
        {
          provider: 'codex',
          native_driver: 'codex',
          native_id: 'codex-native-1',
          thread_id: '33ada382-94c9-4921-bd80-708d87251ae6',
          title: 'Add T3 attribution',
          title_renamed: 1,
          created_at: '2026-12-10T14:00:00.000Z',
          updated_at: '2026-12-10T15:25:00.000Z',
          deleted_at: null,
          archived_at: null,
          worktree_path: null,
          relationship: null,
          workspace_root: '/Users/dev/stim',
        },
        {
          provider: 'claudeAgent',
          native_driver: 'claudeAgent',
          native_id: 'claude-native-1',
          thread_id: 'archived-thread',
          title: 'Archived',
          title_renamed: 1,
          created_at: '2026-12-10T14:00:00.000Z',
          updated_at: '2026-12-10T15:20:00.000Z',
          deleted_at: null,
          archived_at: '2026-12-10T15:21:00.000Z',
          worktree_path: null,
          relationship: null,
          workspace_root: '/Users/dev/stim',
        },
      ],
    },
    APPS,
    'env-123',
    now,
  );
  expect(parsed.sessions).toEqual([
    {
      tool: 't3-code',
      sessionId: '33ada382-94c9-4921-bd80-708d87251ae6',
      cwd: '/Users/dev/stim',
      title: 'Add T3 attribution',
      startedAt: '2026-12-10T14:00:00.000Z',
      lastActiveAt: '2026-12-10T15:25:00.000Z',
      openUrl: 't3code://threads/env-123/33ada382-94c9-4921-bd80-708d87251ae6',
    },
    {
      tool: 't3-code',
      sessionId: delegatedId,
      cwd: '/Users/dev/stim-wt',
      title: 'Worktree worker',
      startedAt: '2026-12-10T15:10:00.000Z',
      lastActiveAt: '2026-12-10T15:28:00.000Z',
      openUrl: `t3code://threads/env-123/${encodeURIComponent(delegatedId)}`,
    },
    {
      tool: 't3-code',
      sessionId: 'unverified-prompt-thread',
      cwd: '/Users/dev/stim',
      startedAt: '2026-12-10T15:12:00.000Z',
      lastActiveAt: '2026-12-10T15:27:00.000Z',
      openUrl: 't3code://threads/env-123/unverified-prompt-thread',
    },
  ]);
  expect(parsed.owners.get('codex:codex-native-1')?.active).toBe(true);
  expect(parsed.owners.get('claude-code:claude-native-1')?.active).toBe(false);
  for (const envId of ['..', '.', 'env-123']) {
    const apps = envId === 'env-123' ? NO_APPS : APPS;
    expect(
      parseT3State(
        {
          threads: [
            {
              thread_id: 't1',
              updated_at: '2026-12-10T15:25:00.000Z',
              workspace_root: '/Users/dev/stim',
            },
          ],
        },
        apps,
        envId,
        now,
      ).sessions[0],
    ).not.toHaveProperty('openUrl');
  }
});

test('Antigravity parser uses title only, decodes file URIs, keeps running conversations, and filters killed or nested rows', () => {
  const now = Date.parse('2026-12-10T15:30:00.000Z');
  const projectA = join(home, 'my app');
  const projectB = join(home, 'other');
  const rows = [
    {
      conversation_id: 'ag-running',
      title: 'Refactor auth',
      preview: 'secret user prompt never read',
      last_modified_time: '2026-12-10 13:00:00.000000+00:00',
      workspace_uris: JSON.stringify([pathToFileURL(projectA).href, 'https://example.com/ignored']),
      status: 'CASCADE_RUN_STATUS_RUNNING',
      parent_conversation_id: '',
      nesting_depth: 0,
      killed: 0,
    },
    {
      conversation_id: 'ag-recent',
      title: '',
      preview: 'do not fall back to preview',
      last_modified_time: '2026-12-10 15:20:00.500000+00:00',
      workspace_uris: JSON.stringify([pathToFileURL(projectB).href]),
      status: 'CASCADE_RUN_STATUS_IDLE',
      parent_conversation_id: '',
      nesting_depth: 0,
      killed: null,
    },
    {
      conversation_id: 'ag-stale',
      title: 'Old idle',
      last_modified_time: '2026-12-10 14:00:00.000000+00:00',
      workspace_uris: JSON.stringify([pathToFileURL(projectB).href]),
      status: 'CASCADE_RUN_STATUS_IDLE',
      parent_conversation_id: '',
      nesting_depth: 0,
      killed: null,
    },
    {
      conversation_id: 'ag-killed',
      title: 'Killed',
      last_modified_time: '2026-12-10 15:29:00.000000+00:00',
      workspace_uris: JSON.stringify([pathToFileURL(projectB).href]),
      status: 'CASCADE_RUN_STATUS_RUNNING',
      parent_conversation_id: '',
      nesting_depth: 0,
      killed: 1,
    },
    {
      conversation_id: 'ag-child',
      title: 'Child',
      last_modified_time: '2026-12-10 15:29:00.000000+00:00',
      workspace_uris: JSON.stringify([pathToFileURL(projectB).href]),
      status: 'CASCADE_RUN_STATUS_RUNNING',
      parent_conversation_id: 'ag-running',
      nesting_depth: 1,
      killed: 0,
    },
  ];
  expect(parseAntigravityConversations(rows, now)).toEqual([
    {
      tool: 'antigravity',
      sessionId: 'ag-running',
      cwd: projectA,
      title: 'Refactor auth',
      lastActiveAt: '2026-12-10T13:00:00.000Z',
    },
    {
      tool: 'antigravity',
      sessionId: 'ag-recent',
      cwd: projectB,
      lastActiveAt: '2026-12-10T15:20:00.500Z',
    },
  ]);
});

test('reconcileAgentSessions suppresses T3-owned duplicates and re-attributes delegated worktree runs to t3-code', () => {
  const owners = new Map([
    [
      'codex:codex-root',
      {
        tool: 'codex' as const,
        nativeId: 'codex-root',
        threadId: 't3-main',
        title: 'Main thread',
        cwd: '/dev/stim',
        hasWorktreePath: false,
        isSubagent: false,
        active: true,
        lastActiveAt: '2026-12-10T15:20:00.000Z',
        openUrl: 't3code://threads/env/t3-main',
      },
    ],
    [
      'codex:codex-worker',
      {
        tool: 'codex' as const,
        nativeId: 'codex-worker',
        threadId: 'thread:delegated:worker',
        title: 'Review PR #7292',
        cwd: '/dev/stim',
        hasWorktreePath: false,
        isSubagent: true,
        active: true,
        lastActiveAt: '2026-12-10T15:25:00.000Z',
        openUrl: 't3code://threads/env/thread%3Adelegated%3Aworker',
      },
    ],
    [
      'codex:codex-root-subagent',
      {
        tool: 'codex' as const,
        nativeId: 'codex-root-subagent',
        threadId: 'thread:delegated:same-root',
        title: 'Same root helper',
        cwd: '/dev/stim',
        hasWorktreePath: false,
        isSubagent: true,
        active: true,
        lastActiveAt: '2026-12-10T15:25:00.000Z',
      },
    ],
    [
      'claude-code:claude-dead',
      {
        tool: 'claude-code' as const,
        nativeId: 'claude-dead',
        threadId: 't3-deleted',
        cwd: '/dev/stim',
        hasWorktreePath: false,
        isSubagent: false,
        active: false,
      },
    ],
  ]);

  const result = reconcileAgentSessions(
    [
      {
        tool: 't3-code',
        sessionId: 't3-main',
        cwd: '/dev/stim',
        title: 'Main thread',
        lastActiveAt: '2026-12-10T15:20:00.000Z',
        openUrl: 't3code://threads/env/t3-main',
      },
    ],
    [
      { tool: 'codex', sessionId: 'codex-root', cwd: '/dev/stim', lastActiveAt: '2026-12-10T15:29:00.000Z' },
      { tool: 'codex', sessionId: 'codex-worker', cwd: '/dev/stim-wt', lastActiveAt: '2026-12-10T15:26:00.000Z' },
      { tool: 'codex', sessionId: 'codex-root-subagent', cwd: '/dev/stim', lastActiveAt: '2026-12-10T15:26:00.000Z' },
      { tool: 'claude-code', sessionId: 'claude-dead', cwd: '/dev/stim', pid: 42 },
      { tool: 'codex', sessionId: 'codex-standalone', cwd: '/dev/other', title: 'Standalone' },
    ],
    owners,
  );

  expect(result).toEqual([
    {
      tool: 't3-code',
      sessionId: 't3-main',
      cwd: '/dev/stim',
      title: 'Main thread',
      lastActiveAt: '2026-12-10T15:29:00.000Z',
      openUrl: 't3code://threads/env/t3-main',
    },
    {
      tool: 't3-code',
      sessionId: 'thread:delegated:worker',
      cwd: '/dev/stim-wt',
      title: 'Review PR #7292',
      lastActiveAt: '2026-12-10T15:26:00.000Z',
      openUrl: 't3code://threads/env/thread%3Adelegated%3Aworker',
    },
    { tool: 'codex', sessionId: 'codex-standalone', cwd: '/dev/other', title: 'Standalone' },
  ]);
});

test('discovery reads T3 Code and Antigravity SQLite stores and deduplicates T3-hosted Codex sessions', async () => {
  const project = join(home, 'stim');
  const worktree = join(home, 'stim-wt');
  const agProject = join(home, 'ag-app');
  mkdirSync(project);
  mkdirSync(worktree);
  mkdirSync(agProject);

  const now = Date.parse('2026-12-10T15:30:00.000Z');
  const { DatabaseSync } = await import('node:sqlite');

  const codexHome = join(home, '.codex');
  mkdirSync(codexHome);
  const codexDb = new DatabaseSync(join(codexHome, 'state_5.sqlite'));
  codexDb.exec(
    'CREATE TABLE threads (id TEXT, cwd TEXT, title TEXT, name TEXT, source TEXT, archived INTEGER, created_at_ms INTEGER, updated_at_ms INTEGER)',
  );
  codexDb
    .prepare('INSERT INTO threads VALUES (?, ?, ?, ?, ?, 0, ?, ?)')
    .run('codex-hosted', worktree, 'prompt', 'Hosted worker', 'cli', now - 60_000, now - 10_000);
  codexDb.close();

  const t3Home = join(home, '.t3', 'userdata');
  mkdirSync(t3Home, { recursive: true });
  writeFileSync(join(t3Home, 'environment-id'), 'env-local-1\n');
  const t3Db = new DatabaseSync(join(t3Home, 'statev2.sqlite'));
  t3Db.exec(`
    CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, workspace_root TEXT);
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY,
      project_id TEXT,
      title TEXT,
      created_at TEXT,
      updated_at TEXT,
      archived_at TEXT,
      deleted_at TEXT,
      payload_json TEXT
    );
    CREATE TABLE orchestration_v2_projection_provider_threads (
      provider_thread_id TEXT PRIMARY KEY,
      thread_id TEXT,
      provider TEXT,
      payload_json TEXT
    );
  `);
  t3Db.prepare('INSERT INTO projection_projects VALUES (?, ?)').run('proj-1', project);
  t3Db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, NULL, NULL, ?)').run(
    't3-main',
    'proj-1',
    'Main T3 Session',
    '2026-12-10T15:00:00.000Z',
    '2026-12-10T10:25:00.000-05:00',
    JSON.stringify({
      worktreePath: null,
      titleRenamed: true,
      lineage: { parentThreadId: null, relationshipToParent: null },
    }),
  );
  t3Db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, NULL, NULL, ?)').run(
    'thread:delegated-task:wt-review',
    'proj-1',
    'Codex Worktree Review',
    '2026-12-10T15:20:00.000Z',
    '2026-12-10T15:28:00.000Z',
    JSON.stringify({
      worktreePath: null,
      titleRenamed: false,
      lastTitleRegeneration: { status: 'renamed' },
      lineage: { parentThreadId: 't3-main', relationshipToParent: 'subagent' },
    }),
  );
  t3Db
    .prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, NULL, ?)')
    .run(
      't3-archived-shadow',
      'proj-1',
      'Archived Shadow',
      '2026-12-10T15:20:00.000Z',
      '2026-12-10T15:29:00.000Z',
      '2026-12-10T15:29:00.000Z',
      JSON.stringify({ worktreePath: null, titleRenamed: true }),
    );
  t3Db
    .prepare('INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?)')
    .run(
      'pt-archived',
      't3-archived-shadow',
      'codex',
      JSON.stringify({ nativeThreadRef: { driver: 'codex', nativeId: 'codex-hosted', strength: 'strong' } }),
    );
  t3Db
    .prepare('INSERT INTO orchestration_v2_projection_provider_threads VALUES (?, ?, ?, ?)')
    .run(
      'pt-1',
      'thread:delegated-task:wt-review',
      'codex',
      JSON.stringify({ nativeThreadRef: { driver: 'codex', nativeId: 'codex-hosted', strength: 'strong' } }),
    );
  t3Db.close();

  const antigravityHome = join(home, '.gemini', 'antigravity');
  mkdirSync(antigravityHome, { recursive: true });
  const agDb = new DatabaseSync(join(antigravityHome, 'conversation_summaries.db'));
  agDb.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT,
      preview TEXT,
      last_modified_time TEXT,
      workspace_uris TEXT,
      status TEXT,
      parent_conversation_id TEXT,
      nesting_depth INTEGER,
      killed INTEGER
    );
  `);
  agDb
    .prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(
      'ag-standalone',
      'Debug build',
      'sensitive prompt',
      '2026-12-10 15:24:00.000000+00:00',
      JSON.stringify([pathToFileURL(agProject).href]),
      'CASCADE_RUN_STATUS_IDLE',
      '',
      0,
      null,
    );
  agDb.close();

  const snapshot = await discoverAgentSessionSnapshot({ home, codexHome, t3Home, antigravityHome, apps: APPS, now });
  expect(snapshot.sessions).toEqual([
    {
      tool: 't3-code',
      sessionId: 't3-main',
      cwd: project,
      title: 'Main T3 Session',
      startedAt: '2026-12-10T15:00:00.000Z',
      lastActiveAt: '2026-12-10T15:25:00.000Z',
      openUrl: 't3code://threads/env-local-1/t3-main',
    },
    {
      tool: 't3-code',
      sessionId: 'thread:delegated-task:wt-review',
      cwd: worktree,
      title: 'Codex Worktree Review',
      startedAt: '2026-12-10T15:20:00.000Z',
      lastActiveAt: '2026-12-10T15:29:50.000Z',
      openUrl: 't3code://threads/env-local-1/thread%3Adelegated-task%3Awt-review',
    },
    {
      tool: 'antigravity',
      sessionId: 'ag-standalone',
      cwd: agProject,
      title: 'Debug build',
      lastActiveAt: '2026-12-10T15:24:00.000Z',
    },
  ]);
  expect(snapshot.aliases).toEqual({
    'codex:codex-hosted': 't3-code:thread:delegated-task:wt-review',
  });
  expect(
    attributeAgentSessions(
      [
        {
          path: worktree,
          root: worktree,
          recorded: {
            tool: 'codex',
            sessionId: 'codex-hosted',
            cwd: worktree,
            lastActiveAt: '2026-12-10T15:29:55.000Z',
          },
        },
      ],
      snapshot.sessions,
      now,
      snapshot.aliases,
    ),
  ).toEqual([
    [
      {
        tool: 't3-code',
        sessionId: 'thread:delegated-task:wt-review',
        cwd: worktree,
        title: 'Codex Worktree Review',
        startedAt: '2026-12-10T15:20:00.000Z',
        lastActiveAt: '2026-12-10T15:29:55.000Z',
        openUrl: 't3code://threads/env-local-1/thread%3Adelegated-task%3Awt-review',
      },
    ],
  ]);

  const db = new DatabaseSync(join(t3Home, 'statev2.sqlite'));
  const task = 'thread:delegated-task:wt-review';
  db.prepare(
    "UPDATE orchestration_v2_projection_threads SET payload_json = json_set(payload_json, '$.worktreePath', ?) WHERE thread_id = ?",
  ).run(worktree, task);
  db.exec('CREATE TABLE orchestration_v2_projection_runs (thread_id TEXT, status TEXT, completed_at TEXT)');
  const insert = db.prepare('INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, ?)');
  insert.run(task, 'completed', new Date(now).toISOString());
  insert.run('t3-main', 'completed', new Date(now).toISOString());
  const read = () => discoverAgentSessionSnapshot({ home, codexHome, t3Home, antigravityHome, apps: APPS, now });
  try {
    const finished = await read();
    expect(finished.sessions.map((session) => session.sessionId)).toEqual(['t3-main', 'ag-standalone']);
    expect(finished.aliases['codex:codex-hosted']).toBe('');
    expect(finished.aliases[`t3-code:${task}`]).toBe('');
    db.prepare(
      'UPDATE orchestration_v2_projection_provider_threads SET payload_json = json_set(payload_json, \'$.pendingBackgroundTasks\', json(\'[{"taskId":"bg-1"}]\')) WHERE thread_id = ?',
    ).run(task);
    const pending = await read();
    expect(pending.sessions.some((session) => session.sessionId === task)).toBe(true);
    expect(pending.aliases['codex:codex-hosted']).toBe(`t3-code:${task}`);
    db.prepare(
      "UPDATE orchestration_v2_projection_provider_threads SET payload_json = json_set(payload_json, '$.pendingBackgroundTasks', json('[]')) WHERE thread_id = ?",
    ).run(task);
    expect((await read()).sessions.some((session) => session.sessionId === task)).toBe(false);
    insert.run(task, 'running', null);
    expect((await read()).sessions.some((session) => session.sessionId === task)).toBe(true);
  } finally {
    db.close();
  }
});
