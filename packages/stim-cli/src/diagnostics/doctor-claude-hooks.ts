import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { quotedPath, type StimContext } from '@stim-cli/core';
import { isJsonObject } from '@stim-cli/core/state';
import { phaseLine } from '../command-output.ts';
import { getExecutor } from '../exec.ts';
import { gitQuietAsync } from '../workspace/git.ts';
import { gitCommonDirAsync, resolveSourceCheckoutAsync } from '../workspace/worktree.ts';
import type { Finding } from './doctor.ts';

const SETTINGS = join('.claude', 'settings.local.json');
const HOOK_TIMEOUT_SECONDS = 600;
const EVENTS = { WorktreeCreate: 'create', WorktreeRemove: 'remove' } as const;
type HookEvent = keyof typeof EVENTS;
const HOOK_EVENTS: HookEvent[] = ['WorktreeCreate', 'WorktreeRemove'];
type Json = Record<string, unknown>;
type HooksState = 'installed' | 'missing' | 'stale' | 'foreign';

const QUOTED = "'((?:[^']|'\\\\'')*)'";
const STIM_HOOK = new RegExp(`^cd ${QUOTED} && ${QUOTED} ${QUOTED} worktree claude-hooks (create|remove)$`);
const unquote = (value: string) => value.replaceAll("'\\''", "'");

// @ref LLP 0032#the-hooks-run-stim-by-absolute-path -- the Claude app's PATH can find another node or stim
// @ref LLP 0032#the-remove-hook-runs-worktree-remove -- from the checkout, since Windows cannot delete the working directory
function hookCommand(event: HookEvent, checkout: string, env: NodeJS.ProcessEnv): string {
  const stim = process.argv[1] ?? getExecutor().findExecutable('stim', { env }) ?? 'stim';
  return `cd ${quotedPath(checkout)} && ${quotedPath(process.execPath)} ${quotedPath(stim)} worktree claude-hooks ${EVENTS[event]}`;
}

function hookGroups(settings: Json, event: HookEvent): unknown[] {
  const list = isJsonObject(settings.hooks) ? settings.hooks[event] : undefined;
  return Array.isArray(list) ? list : [];
}

function groupCommands(group: unknown): string[] {
  const hooks = isJsonObject(group) && Array.isArray(group.hooks) ? group.hooks : [];
  return hooks.map((hook) => (isJsonObject(hook) ? String(hook.command ?? hook.url ?? hook.type) : String(hook)));
}

function isStimGroup(group: unknown, event: HookEvent): boolean {
  const commands = groupCommands(group);
  return commands.length === 1 && STIM_HOOK.exec(commands[0] ?? '')?.[4] === EVENTS[event];
}

/** `settings` with `event`'s hook groups replaced, dropping the event and then `hooks` when they end up empty. */
function withGroups(settings: Json, event: HookEvent, groups: unknown[]): Json {
  const { [event]: _, ...others } = isJsonObject(settings.hooks) ? settings.hooks : {};
  const hooks = groups.length ? { ...others, [event]: groups } : others;
  const { hooks: __, ...rest } = settings;
  return Object.keys(hooks).length ? { ...rest, hooks } : rest;
}

function readSettings(path: string): Json {
  if (!existsSync(path)) return {};
  let text: string;
  try {
    text = readFileSync(path, 'utf-8');
  } catch (error) {
    throw new Error(`${path} could not be read: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error(`${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`, {
      cause: error,
    });
  }
  if (!isJsonObject(value)) throw new Error(`${path} does not hold a JSON object.`);
  return value;
}

function stimHooksState(settings: Json): 'installed' | 'missing' | 'stale' {
  let state: 'installed' | 'missing' | 'stale' = 'installed';
  for (const event of HOOK_EVENTS) {
    const stim = hookGroups(settings, event)
      .flatMap(groupCommands)
      .map((command) => STIM_HOOK.exec(command));
    if (!stim.length) return 'missing';
    if (stim.some((match) => !match || [1, 2, 3].some((at) => !existsSync(unquote(match[at] ?? ''))))) state = 'stale';
  }
  return state;
}

// @ref LLP 0032#one-worktree-provider -- Claude Code merges hooks from these files, so any of them can compete
function settingsFiles(checkout: string, project: string, env: NodeJS.ProcessEnv): { local: string; all: string[] } {
  const local = join(checkout, SETTINGS);
  const user = join(env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json');
  const projects = [...new Set([checkout, project])];
  return {
    local,
    all: [...projects.flatMap((dir) => [join(dir, SETTINGS), join(dir, '.claude', 'settings.json')]), user],
  };
}

function hooksState(
  checkout: string,
  project: string,
  env: NodeJS.ProcessEnv,
): { state: HooksState; local: string; foreign: string[]; unreadable: string[] } {
  const { local, all } = settingsFiles(checkout, project, env);
  const unreadable: string[] = [];
  const foreign = all.filter((path) => {
    let settings: Json;
    try {
      settings = readSettings(path);
    } catch (error) {
      if (path === local) throw error;
      unreadable.push(error instanceof Error ? error.message : String(error));
      return false;
    }
    return HOOK_EVENTS.some((event) => hookGroups(settings, event).some((group) => !isStimGroup(group, event)));
  });
  return { state: foreign.length ? 'foreign' : stimHooksState(readSettings(local)), local, foreign, unreadable };
}

/** The source checkout whose Claude Code settings the hooks belong in, when Claude Code is in use there. */
async function claudeCheckout(root: string, env: NodeJS.ProcessEnv, operation?: StimContext): Promise<string | null> {
  // @ref LLP 0032#macos-and-linux-only -- the hook command is POSIX shell, which Claude Code on Windows may not run
  if (process.platform === 'win32') return null;
  const checkout = await resolveSourceCheckoutAsync(root, { env, signal: operation?.signal, declareFor: operation });
  if ('refusal' in checkout) return null;
  const usesClaude =
    env.CLAUDECODE === '1' || statSync(join(checkout.path, '.claude'), { throwIfNoEntry: false })?.isDirectory();
  return usesClaude ? checkout.path : null;
}

const unreadable = (detail: string): Finding[] => [
  {
    code: 'claude-worktree-hooks-unreadable',
    level: 'note',
    title: 'Claude Code settings could not be read',
    detail,
    fix: 'Fix that settings file, then run stim doctor again.',
  },
];

// @ref LLP 0032#doctor-reports-the-hooks -- a .claude folder or a Claude Code shell, and no Stim hooks yet
export async function claudeHooksFindings(
  root: string,
  env: NodeJS.ProcessEnv,
  operation?: StimContext,
): Promise<Finding[]> {
  const checkout = await claudeCheckout(root, env, operation);
  if (!checkout) return [];
  let inspected: ReturnType<typeof hooksState>;
  try {
    inspected = hooksState(checkout, root, env);
  } catch (error) {
    return unreadable(error instanceof Error ? error.message : String(error));
  }
  const { state, local: path, foreign } = inspected;
  if (inspected.unreadable.length) return unreadable(inspected.unreadable.join(' '));
  if (state === 'installed') return [];
  if (state === 'foreign')
    return [
      {
        code: 'claude-worktree-hooks-foreign',
        level: 'note',
        title: 'Claude Code already has worktree hooks Stim did not write',
        detail: `${foreign.join(', ')} has a WorktreeCreate or WorktreeRemove hook of its own. Claude Code runs every one it finds, so doctor does not add Stim's.`,
        fix: "To have Stim create Claude Code's worktrees, remove those hooks and run stim doctor --fix in a terminal.",
      },
    ];
  return [
    {
      code: state === 'stale' ? 'claude-worktree-hooks-stale' : 'claude-worktree-hooks-missing',
      level: 'note',
      title:
        state === 'stale'
          ? "Claude Code's Stim worktree hooks name a node or stim that no longer exists"
          : 'Claude Code creates worktrees without Stim',
      detail:
        'With Stim worktree hooks, each worktree Claude Code creates for this checkout comes from stim worktree add, already warm, on its own branch beside the checkout, and stim worktree remove removes it. Without them, run stim worktree warm in each new worktree before anything else.',
      fix: `Run stim doctor --fix in a terminal and accept the Claude Code hooks step; it writes ${path}.`,
    },
  ];
}

/** Asks, then writes Stim's worktree hooks where `claudeHooksFindings` reports them missing or stale. */
export async function repairClaudeHooks({
  root,
  env,
  confirm,
  note,
}: {
  root: string;
  env: NodeJS.ProcessEnv;
  confirm: ((question: string) => Promise<boolean>) | null;
  note: (message: string) => void;
}): Promise<void> {
  const checkout = confirm ? await claudeCheckout(root, env) : null;
  if (!confirm || !checkout) return;
  const before = hooksState(checkout, root, env);
  if (before.state !== 'missing' && before.state !== 'stale') return;
  const path = before.local;
  if (before.unreadable.length) {
    note(phaseLine('claude', `kept ${path}: ${before.unreadable.join(' ')}`));
    return;
  }
  // @ref LLP 0032#doctor-reports-the-hooks -- the file holds this machine's paths, so git must not track it
  if ((await gitQuietAsync(checkout, ['ls-files', '--', SETTINGS]))?.trim()) {
    note(phaseLine('claude', `kept ${path}: git tracks it, and the hooks name this machine's paths`));
    return;
  }
  const accepted = await confirm(
    `Write Claude Code worktree hooks to ${path}? Claude Code will then create this checkout's worktrees with stim worktree add and remove them with stim worktree remove. The Claude desktop app then gives no worktree to a session Claude starts or forks.`,
  );
  if (!accepted) {
    note(phaseLine('claude', 'skipped the worktree hooks'));
    return;
  }
  const after = hooksState(checkout, root, env);
  if (after.unreadable.length) {
    note(phaseLine('claude', `kept ${path}: ${after.unreadable.join(' ')}`));
    return;
  }
  if (after.state !== 'missing' && after.state !== 'stale') {
    note(phaseLine('claude', `kept ${path}: its worktree hooks changed while doctor asked`));
    return;
  }
  let settings = readSettings(path);
  for (const event of HOOK_EVENTS)
    settings = withGroups(settings, event, [
      { hooks: [{ type: 'command', command: hookCommand(event, checkout, env), timeout: HOOK_TIMEOUT_SECONDS }] },
    ]);
  const mode = existsSync(path) ? statSync(path).mode & 0o777 : 0o600;
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`, { mode, flag: 'wx' });
  chmodSync(tmp, mode);
  renameSync(tmp, path);
  note(phaseLine('claude', `wrote worktree hooks to ${path}`));
  if ((await gitQuietAsync(checkout, ['check-ignore', '-q', '--', SETTINGS])) !== null) return;
  const common = await gitCommonDirAsync(checkout);
  if (!common) return;
  const exclude = join(common, 'info', 'exclude');
  mkdirSync(dirname(exclude), { recursive: true });
  const text = existsSync(exclude) ? readFileSync(exclude, 'utf-8') : '';
  writeFileSync(exclude, `${text}${text && !text.endsWith('\n') ? '\n' : ''}/${SETTINGS}\n`);
  note(phaseLine('claude', `added /${SETTINGS} to ${exclude} so git ignores it`));
}
