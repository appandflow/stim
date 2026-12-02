import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { CliExit } from '../cli-operation.ts';
import { runCli } from '../cli/define-op.ts';
import { claudeHooksOp } from '../commands/worktree-claude-hooks.ts';
import { resetExecutor } from '../exec.ts';

let base: string;
let root: string;
let settingsPath: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf-8', timeout: 15_000 }).trim();
}

function write(dir: string, rel: string, value: string): void {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), value);
}

async function hooks(cwd: string, args: string[], input?: unknown) {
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
  if (input !== undefined)
    Object.defineProperty(process, 'stdin', { value: Readable.from([JSON.stringify(input)]), configurable: true });
  const previous = process.cwd();
  let code = 0;
  try {
    process.chdir(cwd);
    await runCli(claudeHooksOp, args, { version: '0.0.0' });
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

interface Settings {
  permissions?: unknown;
  hooks: Record<string, { hooks: { command: string }[] }[]>;
}
const settings = (): Settings => JSON.parse(readFileSync(settingsPath, 'utf-8'));
const commandsOf = (value: Settings, event: string): string[] =>
  (value.hooks[event] ?? []).flatMap((group) => group.hooks.map((hook) => hook.command));

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'stim-test-claude-hooks-')));
  root = join(base, 'app');
  settingsPath = join(root, '.claude', 'settings.local.json');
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

test('install adds both hooks beside existing settings once, and uninstall removes only those', async () => {
  const other = { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo checked' }] };
  write(
    root,
    '.claude/settings.local.json',
    JSON.stringify({ permissions: { allow: ['Bash(ls)'] }, hooks: { PreToolUse: [other] } }),
  );

  expect((await hooks(join(root, 'src'), ['install'])).code).toBe(0);
  const installed = readFileSync(settingsPath, 'utf-8');
  expect(settings().permissions).toEqual({ allow: ['Bash(ls)'] });
  expect(settings().hooks.PreToolUse).toEqual([other]);
  for (const [event, action] of [
    ['WorktreeCreate', 'create'],
    ['WorktreeRemove', 'remove'],
  ] as const) {
    const [command] = commandsOf(settings(), event);
    expect(commandsOf(settings(), event)).toHaveLength(1);
    expect(command).toContain(`exec stim worktree claude-hooks ${action};`);
    expect(command).toContain(`exec npx --yes stim worktree claude-hooks ${action};`);
  }

  expect((await hooks(root, ['install'])).code).toBe(0);
  expect(readFileSync(settingsPath, 'utf-8')).toBe(installed);

  expect((await hooks(root, ['uninstall'])).code).toBe(0);
  expect(settings()).toEqual({ permissions: { allow: ['Bash(ls)'] }, hooks: { PreToolUse: [other] } });
});

test('install refuses a worktree hook it did not write and leaves the file alone', async () => {
  const foreign = JSON.stringify({
    hooks: { WorktreeCreate: [{ hooks: [{ type: 'command', command: 'my-vcs new' }] }] },
  });
  write(root, '.claude/settings.local.json', foreign);

  const result = await hooks(root, ['install']);

  expect(result.code).toBe(1);
  expect(result.stderr).toContain('WorktreeCreate: my-vcs new');
  expect(readFileSync(settingsPath, 'utf-8')).toBe(foreign);
});

test('the create hook adds a warm worktree beside the checkout and prints only its path; remove keeps unsaved work', async () => {
  const created = await hooks(base, ['create'], {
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

  const again = await hooks(base, ['create'], { cwd: root, name: 'feat/probe' });
  expect(again.code).toBe(0);
  expect(again.stdout).toBe(`${path}\n`);

  write(path, 'notes.txt', 'unsaved\n');
  const refused = await hooks(path, ['remove'], { worktree_path: path });
  expect(refused.code).toBe(1);
  expect(existsSync(join(path, 'notes.txt'))).toBe(true);

  rmSync(join(path, 'notes.txt'));
  const removed = await hooks(path, ['remove'], { worktree_path: path, hook_event_name: 'WorktreeRemove' });
  expect(removed.code).toBe(0);
  expect(existsSync(path)).toBe(false);
  expect(git(root, 'branch', '--list', 'worktree-feat/probe')).toBe('');
}, 60_000);
