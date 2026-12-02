# LLP 0032: Claude Code worktree hooks

**Type:** Decision
**Status:** Active
**Systems:** Worktrees
**Author:** Claude
**Date:** 2026-12-01
**Related:** LLP 0029

Maintainer decision: "Decision: Stim offers an option to install Claude Code worktree hooks. The skill and `stim guide agent` never tell an agent to avoid its harness's worktree tool. Without the hooks, the guide keeps today's path: use the harness worktree, then `stim worktree warm`.", 2026-12-01 ([comment](https://github.com/appandflow/stim/issues/6788#issuecomment-7333577826)).

## A person opts a checkout in

`stim worktree claude-hooks install` writes a `WorktreeCreate` and a
`WorktreeRemove` hook to the source checkout's `.claude/settings.local.json`.
Nothing else installs them: no doctor repair, setting or default does, because
an agent running a generic repair would otherwise turn them on for a person
who never asked. The project's local settings keep them to that checkout;
user settings would run them in every repository, Stim or not.

The write keeps every other key of the file and is atomic. It refuses when the
file already has a worktree hook Stim did not write: Claude Code takes the
path from the first hook that prints one, so two create hooks would race.
Installing twice changes nothing. `stim worktree claude-hooks uninstall`
removes only the entries Stim wrote.

## The hooks run stim

Each hook's command runs `stim` when it is on `PATH` and `npx --yes stim`
otherwise, with the hook input on stdin: `stim worktree claude-hooks create`
and `stim worktree claude-hooks remove`. Reason: a hook cannot assume a
global install (AGENTS.md invariant 1), and the path of the `stim` that ran
`install` can be an npx cache entry that later disappears. Each hook has a
600-second timeout, since a warm on a checkout that cannot clone copies its
dependencies.

## The create hook adds a warm worktree beside the checkout

The hook reads `cwd` and `name` from its input, resolves the source checkout
from `cwd`, and runs `stim worktree add -b worktree-<name> <path>` from it.
The path is `<checkout>.worktrees/<name>`, beside the checkout, with each `/`
of the name turned into `+` so that one name's folder never holds another's.
The branch keeps the `/`: `stim worktree remove` counts every commit of a
branch whose name has a `+` as unpushed. The worktree is outside every repository, as
Claude Code advises, and on the checkout's volume, so the clone path of LLP
0029 applies. The branch is new and recorded as Stim's, so removal deletes it
when it has no commits of its own. Progress goes to stderr and the real path
is the only stdout line, which Claude Code takes as the worktree.

The hook does not lock the worktree. Claude Code locks only the worktrees
its git path creates, and the Claude desktop app refuses to remove a
worktree locked with `git worktree lock`.

### The worktree starts from the source checkout

The hook passes no commit-ish, so the worktree starts at the source
checkout's `HEAD`, the commit whose dependencies the warm copies. Claude Code's
own git path starts from `origin/<default branch>`, fetched when stale; the
hook input names no base, so Stim picks this one. It needs no network and
cannot refuse, where `--refresh` refuses a dirty or diverged checkout and would
fail the worktree.

### A name Claude Code reuses

When the path is already a linked worktree of the repository, the hook prints
it and changes nothing, as Claude Code resumes its own worktree of the same
name. Any other existing path or branch fails the hook with `git worktree
add`'s refusal.

## The remove hook runs worktree remove

The hook reads `worktree_path` and runs `stim worktree remove` on it, which
stops the workspace, parks its devices, archives its logs, and deletes the
folder and the branch Stim created. It never passes `--force`: uncommitted or
unpushed work makes it refuse, and the hook then exits 1 with the folder kept.
It exits 0 only when the folder is gone.

## What Claude Code does with the hooks

Read from the Claude Code CLI 2.1.284 and Claude desktop app 6.28899.6
bundles ([comment](https://github.com/appandflow/stim/issues/6788#issuecomment-7333745887)):
the `EnterWorktree` tool, `--worktree`, subagents with
`isolation: "worktree"` and the desktop app's own worktrees call the
`WorktreeCreate` hook. The desktop app runs it only in a session a person
starts, and creates no worktree for a session Claude starts or forks while the
hook is configured.
