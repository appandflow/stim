import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import chalk from 'chalk';
import { quotedPath, type StimContext } from '@stim-cli/core';
import { isJsonObject } from '@stim-cli/core/state';
import { exitCli, processContext, runProcessOperation } from '../cli-operation.ts';
import { defineOp, type Op } from '../cli/define-op.ts';
import { upsertProject, withConfigLockAsync } from '../workspace/config.ts';
import { repoRootAsync, resolveSourceCheckoutAsync } from '../workspace/worktree.ts';

type Json = Record<string, unknown>;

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
async function runHook(failure: string, step: (context: StimContext) => Promise<0 | 1>): Promise<void> {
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

const createOp: Op = defineOp({
  name: 'create',
  description:
    'Claude Code WorktreeCreate hook that stim doctor --fix installs: read the hook input on stdin, add a warm worktree beside the source checkout, and print its path',
  run: () =>
    runHook('Could not create the worktree', async (context) => {
      const input = await readHookInput();
      const name = stringField(input, 'name');
      const cwd = stringField(input, 'cwd');
      if (!/^[\w.+/-]+$/.test(name) || name.split('/').some((part) => part === '.' || part === '..'))
        throw new Error(`The worktree name ${JSON.stringify(name)} is not one Claude Code creates.`);
      const reads = { env: context.env, signal: context.signal, declareFor: context };
      const current = await repoRootAsync(cwd, reads);
      if (!current) throw new Error(`${cwd} is not in a git repository.`);
      const checkout = await resolveSourceCheckoutAsync(current, reads);
      if ('refusal' in checkout) throw new Error(checkout.refusal);
      const root = realpathSync(checkout.path);
      // @ref LLP 0032#the-create-hook-adds-a-warm-worktree-beside-the-checkout -- a / of the name becomes + in the folder only
      const path = join(dirname(root), `${basename(root)}.worktrees`, name.replaceAll('/', '+'));
      const { addWorktreeTarget } = await import('./worktree.ts');
      // @ref LLP 0032#the-create-hook-adds-a-warm-worktree-beside-the-checkout -- a failed add names what it kept
      const kept = () => {
        if (existsSync(path))
          context.output(
            'stderr',
            `Kept ${path}. Remove it before using this name again: stim worktree remove ${quotedPath(path)}\n`,
          );
      };
      // @ref LLP 0032#the-worktree-starts-from-the-source-checkout -- no commit-ish, so the source HEAD
      const added = await addWorktreeTarget({ cwd: root, path, branch: `worktree-${name}`, operation: context });
      if (added.exitCode) {
        kept();
        return 1;
      }
      const target = realpathSync(path);
      try {
        // @ref LLP 0032#the-guide-sends-a-hook-worktree-to-exitworktree -- recorded only once Claude Code gets the path
        await withConfigLockAsync(() => upsertProject(target, { worktreeCreatedBy: 'claude-hook' }), context.signal);
      } catch (error) {
        kept();
        throw error;
      }
      context.output('stdout', `${target}\n`);
      return 0;
    }),
});

const removeOp: Op = defineOp({
  name: 'remove',
  description:
    'Claude Code WorktreeRemove hook that stim doctor --fix installs: read the hook input on stdin and run stim worktree remove on its worktree_path',
  run: () =>
    runHook('Could not remove the worktree', async (context) => {
      const path = stringField(await readHookInput(), 'worktree_path');
      if (!existsSync(path)) return 0;
      const { removeWorktreeTarget } = await import('./worktree.ts');
      await removeWorktreeTarget(path, { operation: context });
      return existsSync(path) ? 1 : 0;
    }),
});

export const claudeHooksOp: Op = defineOp({
  name: 'claude-hooks',
  description:
    'The Claude Code worktree hooks stim doctor --fix installs; Claude Code runs them with the hook input on stdin',
  commands: [createOp, removeOp],
});
