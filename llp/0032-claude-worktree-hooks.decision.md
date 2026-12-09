# LLP 0032: Claude Code worktree hooks

**Type:** Decision
**Status:** Active
**Systems:** Worktrees, Doctor
**Author:** Claude
**Date:** 2026-12-01
**Related:** LLP 0029

Maintainer decision: "Decision: Stim offers an option to install Claude Code worktree hooks. The skill and `stim guide agent` never tell an agent to avoid its harness's worktree tool. Without the hooks, the guide keeps today's path: use the harness worktree, then `stim worktree warm`.", 2026-12-01 ([comment](https://github.com/appandflow/stim/issues/6788#issuecomment-7333577826)).

The maintainer then decided, relayed by the coordinating session on
2026-12-01 and not yet quoted on the issue, that installing the hooks is part
of `stim doctor`, that doctor reports them for a checkout with a `.claude/`
folder or when it runs inside Claude Code, that only the interactive repair
writes them, that the hook command names `stim` by absolute path, and that the
scope is Claude Code only.

## Doctor reports the hooks

Doctor reports a note when Claude Code is in use for the checkout and its
worktree hooks are not Stim's: the source checkout has a `.claude/` folder, or
doctor runs in a shell Claude Code started, which sets `CLAUDECODE=1`. A
`CLAUDE.md` alone does not count. The note says what the hooks do and that
`stim doctor --fix` in a terminal installs them. A hook that names a `node` or
`stim` that no longer exists is reported too.

Only `stim doctor --fix` in a terminal writes the hooks, after asking. Doctor
asks through the same confirmation as its other source checkout repairs; an
agent's run has no terminal, so it reports and never edits Claude Code
settings. There is no separate install command and no uninstall: removing the
two entries from the settings file turns the hooks off.

The hooks go in the source checkout's `.claude/settings.local.json`, which
keeps them to that checkout; user settings would run them in every repository.
The repair reads the file again after the yes, so an edit made while doctor
asked is kept, and it writes nothing when the hooks changed meanwhile. The
write keeps every other key, keeps the file's mode, and replaces the file in
one rename. The file names this machine's paths, so the repair leaves a file
git tracks alone, and adds it to the repository's `info/exclude` when git
does not ignore it, as Claude Code does when it creates the file.

### One worktree provider

Claude Code runs every `WorktreeCreate` hook in the settings files it merges,
so a second provider would create a worktree Claude Code never uses. Doctor
reads the local and shared settings of the source checkout and of the project
folder doctor runs in, such as a monorepo app, and the user settings, and when
any of them has a worktree hook Stim did not write, it reports that file and
the repair writes nothing.

## The hooks run stim by absolute path

Each hook command changes to the source checkout, then runs the absolute path
of the `node` running doctor with the path of the `stim` entry that is running
doctor and `worktree claude-hooks create` or `worktree claude-hooks remove`,
with the hook input on stdin. The entry is the path the shell ran, so a global
install's launcher survives upgrades; the `stim` on `PATH` can be an older
copy that has no hook commands. When the launcher runs the engine in a node of
its own, the entry is the engine's versioned file, and doctor reports the hooks
stale after the next engine update. Doctor reports the hooks again when any of the
three paths no longer exists. Reason: Claude Code runs hooks with the Claude app's
environment, whose `PATH` can find another `node` or `stim`, or none. Each hook
has a 600-second timeout, since a warm on a checkout that cannot clone copies
its dependencies.

## The create hook adds a warm worktree beside the checkout

The hook reads `cwd` and `name` from its input, resolves the source checkout
from `cwd`, and runs `stim worktree add -b worktree-<name> <path>` from it.
The path is `<checkout>.worktrees/<name>`, beside the checkout, with each `/`
of the name turned into `+` so that one name's folder never holds another's.
The branch keeps the `/`: `stim worktree remove` counts every commit of a
branch whose name has a `+` as unpushed. The worktree is outside every
repository, as Claude Code advises, and on the checkout's volume, so the clone
path of LLP 0029 applies. The branch is new and recorded as Stim's, so removal
deletes it when it has no commits of its own. Progress goes to stderr and the
real path is the only stdout line, which Claude Code takes as the worktree.

A path or branch that already exists fails the hook with `git worktree add`'s
refusal. The hook never hands back an existing folder, because it cannot tell
a finished worktree from one another hook call is still creating. When
`worktree add` fails after making the folder, as when a `post-checkout` hook
fails, the hook keeps it and prints the `stim worktree remove` command for it:
Claude Code got no path, so it never calls the remove hook for that folder.

The hook does not lock the worktree. Claude Code locks only the worktrees its
git path creates, and the Claude desktop app refuses to remove a worktree
locked with `git worktree lock`.

### The worktree starts from the source checkout

The hook passes no commit-ish, so the worktree starts at the source
checkout's `HEAD`, the commit whose dependencies the warm copies. Claude Code's
own git path starts from `origin/<default branch>`, fetched when stale; the
hook input names no base, so Stim picks this one. It needs no network and
cannot refuse, where `--refresh` refuses a dirty or diverged checkout and would
fail the worktree.

## The remove hook runs worktree remove

The hook reads `worktree_path` and runs `stim worktree remove` on it from the
source checkout, where the hook command changes to, since Windows cannot
delete a working directory and Stim operations never change theirs. Removal
stops the workspace, parks its devices, archives its logs, and deletes the
folder and the branch Stim created. It never passes `--force`: uncommitted or
unpushed work makes it refuse, and the hook then exits 1 with the folder kept.
It exits 0 only when the folder is gone.

Claude Code's `ExitWorktree` cannot check a hook-made worktree for changes, so
it asks for `discard_changes: true` before it calls the remove hook. Stim's
refusal of uncommitted or unpushed work still holds then. The hook cannot tell a
discard from any other removal: in Claude Code CLI 2.1.284 its input holds the
session fields (`session_id`, `transcript_path`, `cwd`, `permission_mode` and
the like), `hook_event_name` and `worktree_path`, and nothing about
`discard_changes`. Since every `ExitWorktree` removal of a hook-made worktree
needs that flag, it would not mark a real discard even if Claude Code passed it.

## The guide sends a hook worktree to ExitWorktree

Issue #6812's fix idea proposes this; the maintainer has not stated it in these
words. The create hook records `worktreeCreatedBy: "claude-hook"` on the workspace
record of the worktree it made, after `worktree add` succeeded and before it
prints the path. A failed add records nothing: Claude Code never got that
folder, so only `stim worktree remove` can clean it up. The field is optional
and older Stim versions ignore it, so the record keeps its format.

When `stim guide agent` runs inside a worktree with that record, keyed by the
worktree root, its cleanup text (CLEAN UP YOUR WORKTREE, the `ownership`
section and the end of the `react-native` workflow) says to commit and push the
work, or discard only work the agent was told to drop, then leave with `ExitWorktree`, `action: "remove"` and
`discard_changes: true`, and not to run `stim worktree remove` first. Reason:
the remove hook already stops the workspace, parks its devices and removes the
worktree and its branch. Agents that ran `stim worktree remove` themselves
then saw `ExitWorktree` refuse, unable to verify the worktree, and fell back to
`action: "keep"`. The text keeps `stim worktree remove`
for an agent whose `ExitWorktree` cannot exit the worktree, such as a subagent
or a later session, and for a folder that is already gone.
Every other worktree keeps the `stim worktree remove` text.

## The guide removes a worktree before its merge

An agent that merges its own pull request first runs `stim stop` and removes
the worktree: `stim worktree remove` from its root, or `ExitWorktree` with
`"remove"` in a hook-made worktree that the agent can leave. It then runs
`gh pr merge <number>` with the repository's merge method from the source
checkout, since a non-interactive `gh pr merge` refuses without one unless a
merge queue applies. An agent that leaves the merge
to someone else reports `stim worktree remove <path>` for them to run before
merging. The guide tells every agent never to pass `--delete-branch` to
`gh pr merge`. Reason: since gh 2.99.0, `gh pr merge --delete-branch` removes a
clean linked worktree that has the pull request branch checked out before it
deletes the branch (cli/cli#14007), so the folder goes with no Stim involvement
and its devices and workspace record stay behind. GitHub's "Automatically
delete head branches" setting already deletes the remote branch on merge, so
the flag adds nothing there. When the folder is already gone, the guide sends
the agent to `stim worktree remove <path>` from the source checkout, which
reclaims a deleted folder (#4525), also while its Metro still runs since #7176.
The guide says `stim stop`, then `stim worktree remove`, as two steps rather
than the decision's `&&` chain; the agent that wrote this chose that, not the
maintainer, because `stim stop` refuses in a worktree with no app
while `stim worktree remove` still removes it. `stim stop` gets no path
argument for this case.

Maintainer decision: "Yes for both", 2026-12-09, choosing: before merging, run `stim stop && stim worktree remove`; do not pass `--delete-branch` to `gh pr merge`; if the folder is already gone, run `stim worktree remove <old path>` from the source checkout; no new `stim stop <path>` flag. (#7187)

## macOS and Linux only

The hook command is POSIX shell. On Windows Claude Code runs hooks in Git Bash
when it finds it and in PowerShell otherwise, which runs neither the quoting
nor `&&` of that command, so doctor reports and installs nothing on Windows.

## What Claude Code does with the hooks

Read from the Claude Code CLI 2.1.284 and Claude desktop app 6.28899.6
bundles ([comment](https://github.com/appandflow/stim/issues/6788#issuecomment-7333745887)):
the `EnterWorktree` tool, `--worktree`, subagents with
`isolation: "worktree"` and the desktop app's own worktrees call the
`WorktreeCreate` hook. The desktop app runs it only in a session a person
starts, and creates no worktree for a session Claude starts or forks while the
hook is configured.
