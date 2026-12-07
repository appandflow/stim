import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { CliExit } from '../cli-operation.ts';
import { runCli } from '../cli/define-op.ts';
import { guideOp } from '../commands/guide.ts';
import { claudeHooksOp } from '../commands/worktree-claude-hooks.ts';
import { claudeHooksFindings, repairClaudeHooks } from '../diagnostics/doctor-claude-hooks.ts';
import { resetExecutor } from '../exec.ts';
import { getProject } from '../workspace/config.ts';

let base: string;
let root: string;
let settingsPath: string;
let env: NodeJS.ProcessEnv;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf-8', timeout: 15_000 }).trim();
}

function write(dir: string, rel: string, value: string): void {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), value);
}

interface Settings {
  permissions?: unknown;
  hooks: Record<string, { hooks: { command: string }[] }[]>;
}
const settings = (): Settings => JSON.parse(readFileSync(settingsPath, 'utf-8'));
const commandsOf = (value: Settings, event: string): string[] =>
  (value.hooks[event] ?? []).flatMap((group) => group.hooks.map((hook) => hook.command));
const codes = async () => (await claudeHooksFindings(root, env)).map((finding) => finding.code);
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

async function repair(answer: boolean | null | ((question: string) => Promise<boolean>), project = root) {
  const questions: string[] = [];
  const notes: string[] = [];
  await repairClaudeHooks({
    root: project,
    env,
    confirm:
      answer === null
        ? null
        : async (question) => {
            questions.push(question);
            return typeof answer === 'function' ? answer(question) : answer;
          },
    note: (line) => notes.push(line),
  });
  return { questions, notes };
}

async function runHook(cwd: string, action: 'create' | 'remove', input: unknown) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  vi.spyOn(console, 'error').mockImplementation((value) => stderr.push(`${String(value)}\n`));
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    stdout.push(String(chunk));
    return true;
  });
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    stderr.push(String(chunk));
    return true;
  });
  const stdin = Object.getOwnPropertyDescriptor(process, 'stdin');
  Object.defineProperty(process, 'stdin', { value: Readable.from([JSON.stringify(input)]), configurable: true });
  const previous = process.cwd();
  let code = 0;
  try {
    process.chdir(cwd);
    await runCli(claudeHooksOp, [action], { version: '0.0.0' });
  } catch (error) {
    if (!(error instanceof CliExit)) throw error;
    code = error.exitCode;
  } finally {
    process.chdir(previous);
    if (stdin) Object.defineProperty(process, 'stdin', stdin);
    vi.restoreAllMocks();
  }
  return { stdout: stdout.join(''), stderr: stderr.join(''), code };
}

async function agentGuide(cwd: string): Promise<string> {
  const printed: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((value) => printed.push(String(value)));
  const previous = process.cwd();
  try {
    process.chdir(cwd);
    await runCli(
      guideOp(async () => null),
      ['agent'],
      { version: '0.0.0' },
    );
  } finally {
    process.chdir(previous);
    vi.restoreAllMocks();
  }
  return printed.join('\n');
}

const HOOK_CLEANUP = /ExitWorktree, action "remove" and\s+discard_changes: true/;

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'stim-test-claude-hooks-')));
  root = join(base, 'app');
  settingsPath = join(root, '.claude', 'settings.local.json');
  env = { PATH: process.env.PATH, CLAUDE_CONFIG_DIR: join(base, 'claude-user') };
  process.env.STIM_HOME = join(base, 'home');
  mkdirSync(root);
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.name', 'test');
  git(root, 'config', 'user.email', 'test@example.com');
  git(root, 'config', 'commit.gpgsign', 'false');
  write(root, '.gitignore', 'node_modules/\n.claude/settings.local.json\n');
  write(root, 'package.json', '{"name":"hooks-fixture"}\n');
  write(root, 'src/index.js', 'export {};\n');
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'first');
  write(root, 'node_modules/pkg/index.js', 'package\n');
}, 30_000);

afterEach(() => {
  resetExecutor();
  process.exitCode = 0;
  delete process.env.STIM_HOME;
  rmSync(base, { recursive: true, force: true });
});

test('doctor reports the hooks only for a .claude folder or a Claude Code shell', async () => {
  expect(await codes()).toEqual([]);
  expect((await repair(true)).questions).toEqual([]);
  expect(existsSync(settingsPath)).toBe(false);

  env.CLAUDECODE = '1';
  expect(await codes()).toEqual(['claude-worktree-hooks-missing']);

  delete env.CLAUDECODE;
  mkdirSync(join(root, '.claude'));
  expect((await claudeHooksFindings(join(root, 'src'), env)).map((finding) => finding.code)).toEqual([
    'claude-worktree-hooks-missing',
  ]);
});

test('the repair writes the hooks only after a yes in a terminal, keeping the rest of the file and its mode', async () => {
  const other = { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo checked' }] };
  const original = JSON.stringify({ permissions: { allow: ['Bash(ls)'] }, hooks: { PreToolUse: [other] } });
  write(root, '.claude/settings.local.json', original);
  chmodSync(settingsPath, 0o600);

  expect(await repair(null)).toEqual({ questions: [], notes: [] });
  expect((await repair(false)).questions).toHaveLength(1);
  expect(readFileSync(settingsPath, 'utf-8')).toBe(original);

  await repair(true);
  expect(settings().permissions).toEqual({ allow: ['Bash(ls)'] });
  expect(settings().hooks.PreToolUse).toEqual([other]);
  for (const [event, action] of [
    ['WorktreeCreate', 'create'],
    ['WorktreeRemove', 'remove'],
  ] as const) {
    expect(commandsOf(settings(), event)).toEqual([
      expect.stringMatching(
        new RegExp(
          `^cd '${escapeRegExp(realpathSync(root))}' && '${escapeRegExp(process.execPath)}' '/[^']+' worktree claude-hooks ${action}$`,
        ),
      ),
    ]);
  }
  expect(statSync(settingsPath).mode & 0o777).toBe(0o600);
  expect(await codes()).toEqual([]);
  expect((await repair(true)).questions).toEqual([]);
});

test('a hook naming a node or stim that is gone is reported and rewritten', async () => {
  const gone = `cd '${root}' && '/gone/node' '/gone/stim' worktree claude-hooks`;
  write(
    root,
    '.claude/settings.local.json',
    JSON.stringify({
      hooks: {
        WorktreeCreate: [{ hooks: [{ type: 'command', command: `${gone} create` }] }],
        WorktreeRemove: [{ hooks: [{ type: 'command', command: `${gone} remove` }] }],
      },
    }),
  );

  expect(await codes()).toEqual(['claude-worktree-hooks-stale']);
  await repair(true);
  expect(commandsOf(settings(), 'WorktreeCreate')).toEqual([expect.not.stringContaining('/gone/')]);
  expect(await codes()).toEqual([]);
});

test('a worktree hook in another settings file Claude Code reads stops the repair', async () => {
  const shared = JSON.stringify({
    hooks: { WorktreeCreate: [{ hooks: [{ type: 'command', command: 'my-vcs new' }] }] },
  });
  write(root, '.claude/settings.json', shared);

  const [finding] = await claudeHooksFindings(root, env);
  expect(finding?.code).toBe('claude-worktree-hooks-foreign');
  expect(finding?.detail).toContain(join(root, '.claude', 'settings.json'));
  expect((await repair(true)).questions).toEqual([]);
  expect(existsSync(settingsPath)).toBe(false);

  rmSync(join(root, '.claude', 'settings.json'));
  write(join(base, 'claude-user'), 'settings.json', shared);
  expect(await codes()).toEqual(['claude-worktree-hooks-foreign']);
});

test('a settings file Stim does not write that is not JSON is a note and the repair skips it; the file Stim writes fails the repair', async () => {
  mkdirSync(join(root, '.claude'));
  const user = join(base, 'claude-user', 'settings.json');
  write(join(base, 'claude-user'), 'settings.json', '{ // a comment\n}');

  const [finding] = await claudeHooksFindings(root, env);
  expect(finding).toMatchObject({ code: 'claude-worktree-hooks-unreadable', detail: expect.stringContaining(user) });
  expect(await repair(true)).toEqual({ questions: [], notes: [expect.stringContaining(user)] });
  expect(existsSync(settingsPath)).toBe(false);

  rmSync(user);
  mkdirSync(user);
  expect((await claudeHooksFindings(root, env))[0]?.detail).toContain(`${user} could not be read`);
  rmSync(user, { recursive: true });

  write(root, '.claude/settings.local.json', '{ // a comment\n}');
  expect(await codes()).toEqual(['claude-worktree-hooks-unreadable']);
  await expect(repair(true)).rejects.toThrow(settingsPath);
});

test('the create hook adds a warm worktree beside the checkout and prints only its path; remove keeps unsaved work', async () => {
  const created = await runHook(base, 'create', {
    cwd: join(root, 'src'),
    name: 'feat/probe',
    hook_event_name: 'WorktreeCreate',
  });

  const path = join(base, 'app.worktrees', 'feat+probe');
  expect(created.code).toBe(0);
  expect(created.stdout).toBe(`${path}\n`);
  expect(git(path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('worktree-feat/probe');
  expect(git(path, 'rev-parse', 'HEAD')).toBe(git(root, 'rev-parse', 'HEAD'));
  expect(readFileSync(join(path, 'node_modules/pkg/index.js'), 'utf-8')).toBe('package\n');
  expect(git(root, 'worktree', 'list', '--porcelain')).not.toContain('locked');
  expect(getProject(path)?.worktreeCreatedBy).toBe('claude-hook');
  expect(await agentGuide(join(path, 'src'))).toMatch(HOOK_CLEANUP);
  expect(await agentGuide(root)).not.toMatch(HOOK_CLEANUP);

  const again = await runHook(base, 'create', { cwd: root, name: 'feat/probe' });
  expect(again.code).toBe(1);
  expect(again.stdout).toBe('');

  write(path, 'notes.txt', 'unsaved\n');
  const refused = await runHook(path, 'remove', { worktree_path: path });
  expect(refused.code).toBe(1);
  expect(existsSync(join(path, 'notes.txt'))).toBe(true);

  rmSync(join(path, 'notes.txt'));
  const removed = await runHook(path, 'remove', { worktree_path: path, hook_event_name: 'WorktreeRemove' });
  expect(removed.code).toBe(0);
  expect(existsSync(path)).toBe(false);
  expect(git(root, 'branch', '--list', 'worktree-feat/probe')).toBe('');
}, 60_000);

test('the repair keeps an edit made while it asked, and git ignores the file it writes', async () => {
  write(root, '.gitignore', 'node_modules/\n');
  git(root, 'commit', '-qam', 'stop ignoring local settings');
  mkdirSync(join(root, '.claude'));

  await repair(async () => {
    write(root, '.claude/settings.local.json', JSON.stringify({ permissions: { allow: ['Bash(ls)'] } }));
    return true;
  });

  expect(settings().permissions).toEqual({ allow: ['Bash(ls)'] });
  expect(commandsOf(settings(), 'WorktreeCreate')).toHaveLength(1);
  expect(readFileSync(join(root, '.git/info/exclude'), 'utf-8')).toContain('/.claude/settings.local.json\n');
  expect(git(root, 'check-ignore', '.claude/settings.local.json')).toBe('.claude/settings.local.json');
});

test('the repair leaves a settings file git tracks alone', async () => {
  write(root, '.claude/settings.local.json', '{}\n');
  git(root, 'add', '-f', '.claude/settings.local.json');
  git(root, 'commit', '-qm', 'track local settings');

  const { questions, notes } = await repair(true);

  expect(questions).toEqual([]);
  expect(notes.join('\n')).toContain('git tracks it');
  expect(readFileSync(settingsPath, 'utf-8')).toBe('{}\n');
});

test("a worktree hook in a monorepo app's own settings stops the repair", async () => {
  const app = join(root, 'src');
  write(
    app,
    '.claude/settings.json',
    JSON.stringify({ hooks: { WorktreeCreate: [{ hooks: [{ type: 'command', command: 'my-vcs new' }] }] } }),
  );

  expect((await claudeHooksFindings(app, { ...env, CLAUDECODE: '1' })).map((finding) => finding.code)).toEqual([
    'claude-worktree-hooks-foreign',
  ]);
  env.CLAUDECODE = '1';
  expect((await repair(true, app)).questions).toEqual([]);
});

test('a create hook whose worktree add fails after making the folder names how to remove it', async () => {
  write(root, '.git/hooks/post-checkout', '#!/bin/sh\nexit 1\n');
  chmodSync(join(root, '.git/hooks/post-checkout'), 0o755);

  const created = await runHook(base, 'create', { cwd: root, name: 'broken' });

  const path = join(base, 'app.worktrees', 'broken');
  expect(created.code).toBe(1);
  expect(created.stdout).toBe('');
  expect(created.stderr).toContain(`stim worktree remove '${path}'`);
  expect(getProject(realpathSync(path))?.worktreeCreatedBy).toBeUndefined();
  expect(await agentGuide(path)).not.toMatch(HOOK_CLEANUP);
}, 60_000);
