import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import chalk from 'chalk';
import type { StimContext } from '@stim-cli/core';
import { isJsonObject } from '@stim-cli/core/state';
import { exitCli, processContext, runProcessOperation } from '../cli-operation.ts';
import { defineOp, type Op } from '../cli/define-op.ts';
import { repoRootAsync, resolveSourceCheckoutAsync } from '../workspace/worktree.ts';

const SETTINGS = join('.claude', 'settings.local.json');
const HOOK_TIMEOUT_SECONDS = 600;
const EVENTS = { WorktreeCreate: 'create', WorktreeRemove: 'remove' } as const;
type HookEvent = keyof typeof EVENTS;
const HOOK_EVENTS: HookEvent[] = ['WorktreeCreate', 'WorktreeRemove'];
type Json = Record<string, unknown>;

// @ref LLP 0032#the-hooks-run-stim -- a global stim when there is one, npx otherwise
function hookCommand(event: HookEvent): string {
  const args = `worktree claude-hooks ${EVENTS[event]}`;
  return `if command -v stim >/dev/null 2>&1; then exec stim ${args}; else exec npx --yes stim ${args}; fi`;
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
  return commands.length === 1 && commands[0] === hookCommand(event);
}

/** `settings` with `event`'s hook groups replaced, dropping the event and then `hooks` when they end up empty. */
function withGroups(settings: Json, event: HookEvent, groups: unknown[]): Json {
  const { [event]: _, ...others } = isJsonObject(settings.hooks) ? settings.hooks : {};
  const hooks = groups.length ? { ...others, [event]: groups } : others;
  const { hooks: __, ...rest } = settings;
  return Object.keys(hooks).length ? { ...rest, hooks } : rest;
}

/** The folder a hook-created worktree named `name` gets, beside the source checkout. */
function hookWorktreePath(checkout: string, name: string): string {
  return join(dirname(checkout), `${basename(checkout)}.worktrees`, name.replaceAll('/', '+'));
}

async function sourceRoot(cwd: string, context: StimContext): Promise<string> {
  const reads = { env: context.env, signal: context.signal, declareFor: context };
  const current = await repoRootAsync(cwd, reads);
  if (!current) throw new Error(`${cwd} is not in a git repository.`);
  const checkout = await resolveSourceCheckoutAsync(current, reads);
  if ('refusal' in checkout) throw new Error(checkout.refusal);
  return realpathSync(checkout.path);
}

function readSettings(path: string): Json {
  if (!existsSync(path)) return {};
  const value: unknown = JSON.parse(readFileSync(path, 'utf-8'));
  if (!isJsonObject(value)) throw new Error(`${path} does not hold a JSON object.`);
  return value;
}

function writeSettings(path: string, settings: Json): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`);
  renameSync(tmp, path);
}

async function readHookInput(): Promise<Json> {
  let text = '';
  for await (const chunk of process.stdin) text += String(chunk);
  const value: unknown = JSON.parse(text);
  if (!isJsonObject(value)) throw new Error('The hook input is not a JSON object.');
  return value;
}

function stringField(input: Json, field: string): string {
  const value = input[field];
  if (typeof value !== 'string' || value === '') throw new Error(`The hook input has no ${field}.`);
  return value;
}

/** Runs `step` as this process's operation, printing a thrown error after `failure`, and exits with its code. */
async function runHookCommand(failure: string, step: (context: StimContext) => Promise<0 | 1>): Promise<void> {
  const { value, interrupted } = await runProcessOperation(processContext('').cwd, async (context) => {
    try {
      return await step(context);
    } catch (error) {
      context.output(
        'stderr',
        `${chalk.red(`${failure}: ${error instanceof Error ? error.message : String(error)}`)}\n`,
      );
      return 1;
    }
  });
  const code = interrupted ?? value;
  if (code !== 0) exitCli(code);
}

const installOp: Op = defineOp({
  name: 'install',
  description: `Write Claude Code WorktreeCreate and WorktreeRemove hooks that run stim worktree add and stim worktree remove to the source checkout's ${SETTINGS}`,
  run: () =>
    runHookCommand('Could not install the hooks', async (context) => {
      const root = await sourceRoot(context.cwd, context);
      const path = join(root, SETTINGS);
      let settings = readSettings(path);
      const foreign = HOOK_EVENTS.flatMap((event) =>
        hookGroups(settings, event)
          .filter((group) => !isStimGroup(group, event))
          .flatMap((group) => groupCommands(group).map((command) => `${event}: ${command}`)),
      );
      if (foreign.length) {
        context.output(
          'stderr',
          `${chalk.red(`${path} already has worktree hooks Stim did not write:\n  ${foreign.join('\n  ')}`)}\n` +
            `${chalk.dim('Claude Code takes one WorktreeCreate hook. Remove those hooks, then run stim worktree claude-hooks install again.')}\n`,
        );
        return 1;
      }
      let changed = false;
      for (const event of HOOK_EVENTS) {
        if (hookGroups(settings, event).length) continue;
        settings = withGroups(settings, event, [
          { hooks: [{ type: 'command', command: hookCommand(event), timeout: HOOK_TIMEOUT_SECONDS }] },
        ]);
        changed = true;
      }
      if (changed) writeSettings(path, settings);
      context.output(
        'stderr',
        `${changed ? 'Installed' : 'Already installed:'} Claude Code worktree hooks in ${path}\n` +
          `${chalk.dim(`New worktrees go to ${hookWorktreePath(root, '<name>')}. Remove the hooks with stim worktree claude-hooks uninstall.`)}\n`,
      );
      return 0;
    }),
});

const uninstallOp: Op = defineOp({
  name: 'uninstall',
  description: `Remove the hooks stim worktree claude-hooks install wrote from the source checkout's ${SETTINGS}`,
  run: () =>
    runHookCommand('Could not uninstall the hooks', async (context) => {
      const path = join(await sourceRoot(context.cwd, context), SETTINGS);
      const before = readSettings(path);
      const after = HOOK_EVENTS.reduce(
        (settings, event) =>
          withGroups(
            settings,
            event,
            hookGroups(settings, event).filter((group) => !isStimGroup(group, event)),
          ),
        before,
      );
      const changed = JSON.stringify(after) !== JSON.stringify(before);
      if (changed) writeSettings(path, after);
      context.output(
        'stderr',
        changed ? `Removed Stim's worktree hooks from ${path}\n` : `${path} has no Stim worktree hooks.\n`,
      );
      return 0;
    }),
});

const createOp: Op = defineOp({
  name: 'create',
  description:
    'Claude Code WorktreeCreate hook: read the hook input on stdin, add a warm worktree beside the source checkout, and print its path',
  run: () =>
    runHookCommand('Could not create the worktree', async (context) => {
      const input = await readHookInput();
      const name = stringField(input, 'name');
      if (!/^[\w.+/-]+$/.test(name) || name.split('/').some((part) => part === '.' || part === '..'))
        throw new Error(`The worktree name ${JSON.stringify(name)} is not one Claude Code creates.`);
      const root = await sourceRoot(stringField(input, 'cwd'), context);
      const path = hookWorktreePath(root, name);
      // @ref LLP 0032#a-name-claude-code-reuses -- the same name enters the worktree already there
      const real = existsSync(path) ? realpathSync(path) : null;
      const { entries } = await resolveSourceCheckoutAsync(root, { env: context.env, declareFor: context });
      if (!real || !entries.some((entry) => existsSync(entry.path) && realpathSync(entry.path) === real)) {
        const { addWorktreeTarget } = await import('./worktree.ts');
        // @ref LLP 0032#the-worktree-starts-from-the-source-checkout -- no commit-ish, so the source HEAD
        const added = await addWorktreeTarget({ cwd: root, path, branch: `worktree-${name}`, operation: context });
        if (added.exitCode) return 1;
      }
      context.output('stdout', `${realpathSync(path)}\n`);
      return 0;
    }),
});

const removeHookOp: Op = defineOp({
  name: 'remove',
  description:
    'Claude Code WorktreeRemove hook: read the hook input on stdin and run stim worktree remove on its worktree_path',
  run: () =>
    runHookCommand('Could not remove the worktree', async (context) => {
      const path = stringField(await readHookInput(), 'worktree_path');
      const { removeWorktreeTarget } = await import('./worktree.ts');
      if (existsSync(path)) await removeWorktreeTarget(path, { operation: context });
      return existsSync(path) ? 1 : 0;
    }),
});

export const claudeHooksOp: Op = defineOp({
  name: 'claude-hooks',
  description: 'Install, run and remove Claude Code hooks that create and remove worktrees with Stim',
  commands: [installOp, uninstallOp, createOp, removeHookOp],
});
