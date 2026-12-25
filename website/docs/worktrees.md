---
title: 'Worktree isolation'
sidebar_position: 2
description: 'Run parallel worktrees with separate devices and shared build caches.'
---

import StimTabs from '@site/src/components/StimTabs';
import PromptBox from '@site/src/components/PromptBox';

:::note[Command examples]

Commands use `stim`. If it is not installed globally, replace `stim` with
`npx stim`.

:::

Give each task its own Git worktree. Stim gives each one its own Metro port and
device, and they all share the build cache, so a second worktree usually skips
the native build.

<PromptBox title="Work on two changes at once">
{`Make this change in a separate worktree and validate it on iOS. Keep my current checkout untouched.`}
</PromptBox>

## Create and warm

<StimTabs
code={`stim worktree add -b feature-x ../feature-x HEAD
cd ../feature-x`}
/>

`stim worktree add` takes the path, `-b <branch>` and commit of `git worktree add` and creates an
ordinary Git worktree that is already warm. On macOS and Linux, with the new
path on the source checkout's volume and a file system that clones (APFS,
btrfs or XFS), it clones the source checkout, so the new
worktree takes almost no disk space until its files change. It always starts
clean at the commit you name: uncommitted edits, staged changes and untracked
files stay in the source checkout. Submodule folders start empty, as Git
leaves them. Anywhere else Git creates the worktree and Stim copies into it.

The tracked files are the same either way: the same bytes, permission bits,
names and extended attributes as `git worktree add` writes. Stim keeps a cloned
file only when it is exactly that, and lets Git write the rest, such as a file
a filter or a line-ending rule converts. What a cloned file keeps from the
source checkout is its modification time, usually a file flag such as
`hidden`, and the `com.apple.provenance` attribute macOS sets.

Git also creates the worktree, with no clone, when `core.autocrlf=true`,
`core.eol=crlf`, `core.symlinks=false` or `attr.tree` is set, when Git is
older than 2.41, when two tracked paths differ only in
letter case, or when a tracked folder is spelled another way on disk than in
Git. The command prints which way it took and why.

Git LFS files are among the files Git writes, so each worktree holds a full
copy of them. `git lfs dedup`, run at the worktree root, replaces them with clones
of the objects in the LFS store, but it removes each file (macOS) or empties
it (Linux) before cloning. When a clone then fails, for example because the
worktree and the LFS store are on different volumes, it reports the file as
skipped and still exits 0. Run `git status` afterwards: such a file shows as
deleted or modified. `git checkout -- <path>` writes it again from the LFS
store; `git lfs checkout` restores only the deleted ones.

For a worktree something else created, such as an agent harness, warm it
yourself:

<StimTabs
code={`cd ../feature-x
stim worktree warm`}
/>

Both copy the Git-ignored files the worktree is missing from
the source checkout, such as `node_modules`, Pods and `.env`. They skip an entry
the worktree's branch does not ignore. Neither overwrites tracked files or
entries that already exist, and neither installs packages. If one reports a
lockfile mismatch, run your install command.

- To leave files out, list patterns in the source checkout's
  `.worktreeexclude` or set `worktree.exclude`.
- In a Cargo workspace whose main checkout holds no debug build,
  `stim worktree add` also clones `target/debug` from the linked worktree that
  built last, when it is on the same volume and not building. Registry and git
  dependencies stay built, and Cargo compiles the workspace's own crates again.
  To turn this off, exclude `target`.
- `stim worktree warm --refresh` and `stim worktree add --refresh` first
  fast-forward the source checkout to its upstream and install what changed.
  They refuse a dirty or diverged source checkout, and `add` then creates no
  worktree. With no commit, `add --refresh` starts the worktree at the
  refreshed source checkout's commit, even when you run it from another
  worktree.

### Claude Code worktrees

Claude Code can create a session's worktree with a `WorktreeCreate` hook
instead of Git, and remove it with a `WorktreeRemove` hook. When the checkout
has a `.claude/` folder, or you run doctor inside Claude Code, `stim doctor`
reports whether Stim's hooks are installed. To install them, run this in a
terminal and answer yes to the Claude Code hooks step:

<StimTabs code={`stim doctor --fix`} />

Doctor writes the two hooks to the source checkout's
`.claude/settings.local.json`, naming `node` and `stim` by absolute path,
since Claude Code runs hooks with its own environment, and keeps that file out
of Git. It writes nothing when an agent runs it, nothing when a Claude Code
settings file already has worktree hooks of its own, and nothing on Windows,
where Claude Code may run hooks in PowerShell. A new worktree then comes from
`stim worktree add`, already warm, at `<checkout>.worktrees/<name>` beside the
checkout, on a new branch `worktree-<name>` at the source checkout's commit.
Removing it runs `stim worktree remove`, which refuses uncommitted or unpushed
work and keeps the folder. In such a worktree, `stim guide agent` tells the
agent to commit and push its work, or discard only what it was told to drop,
then leave with Claude Code's
`ExitWorktree` tool, `action: "remove"` and `discard_changes: true`, instead
of running `stim worktree remove` itself. To turn the hooks off, delete the two
entries from that file.

Claude Code calls these hooks for its `EnterWorktree` tool, `--worktree`,
subagents with `isolation: "worktree"` and worktrees the Claude desktop app
creates. The desktop app runs a `WorktreeCreate` hook only in a session a
person starts, and gives no worktree to a session Claude starts or forks while
the hook is installed.

## Work in parallel

Each worktree is its own workspace, so stopping one leaves the others running.
Watch them all in Stim Desktop or with `stim status --watch`.

## Remove a worktree

From the worktree root:

<StimTabs
code={`stim stop
stim worktree remove`}
/>

This deletes the checkout with its git-ignored files, such as `.env` (it
reports some that differ from the source checkout, best effort, so copy out
the ones you need first), its build outputs and Metro port,
and the branch if Stim created it and nothing else uses it. It runs each
service's `teardown`, archives the logs, and parks its owned devices for reuse,
or deletes them at critical disk pressure, with parking set to `0`, or when
parking fails. It refuses uncommitted,
untracked or unpushed work and initialized submodules. `--force` removes them
anyway and discards that work. A Git-locked worktree, one that contains another
worktree, and the one your running Stim comes from are protected even with
`--force`. Claude Code locks a worktree it created while its session works
there; Stim names that lock and prints the `git worktree unlock` command for
that session to run before it retries.

Run from the source checkout, it reclaims that checkout's Stim environment and
leaves the files. It keeps workspaces for linked worktrees of the same
repository, including those nested inside the source checkout. If you or your
agent's harness deleted a worktree, pass its path to `stim worktree remove` to
reclaim what it held. Since gh 2.99.0, `gh pr merge --delete-branch` deletes a
clean worktree that has the pull request branch checked out, so remove the
worktree as above before you merge and leave `--delete-branch` out.

## Remove finished worktrees in bulk {/* #remove-finished-worktrees-in-bulk */}

`stim worktree list` shows each worktree's size, age and what cleanup would do,
without deleting anything. Sizes it has not measured yet show `measuring` and
appear on the next run; `stim worktree list --refresh` measures them first.

<StimTabs
code={`stim gc --dry-run
stim gc`}
/>

Automatic maintenance, and `stim gc` when you run it:

- Removes worktrees Stim used once their branch or pull request merged or the
  pull request closed, after a two-hour grace period (`gc.worktreeGraceMinutes`).
- Removes clean, inactive worktrees with no commits of their own.
- Keeps active, locked and pinned worktrees, and unpushed commits it cannot
  prove were merged. A worktree with a detached HEAD, or a branch name no pull
  request has, counts as merged when
  GitHub has a merged pull request whose head is that commit or contains it.
- Saves a recovery archive before removing a finished worktree with
  uncommitted changes, and prints the restore commands. The archive can contain
  secrets. Git-ignored files in a worktree are disposable state and go with
  it, even a `.env.local` the main checkout lacks: keep what matters in the
  main checkout or outside the repository.
- Shrinks a worktree idle for `idle.dormantDays` (1 day): its build outputs,
  devices, `node_modules` and Pods go. The next Stim command there restores
  the dependencies with `stim worktree warm`. List the folders your own scripts
  build into in [`worktree.outputs`](./maintenance.md) and they go too.

To protect a checkout, run `git worktree lock` or pin it with
`maintenance.keep`. To stop automatic removal, set
`maintenance.removeFinishedWorktrees` to `false`. [How cleanup
works](./maintenance.md) has the automatic rules and settings.

## Checkouts Stim never ran in {/* #checkouts-stim-never-ran-in */}

Stim can also clean checkouts where no `stim` command ever ran, but only in
folders you name:

<StimTabs
code={`stim settings set maintenance.managedFolders '["~/Developer"]' --scope machine
stim gc --dry-run`}
/>

In those folders Stim treats recognised projects and their linked worktrees
like its own, and removes a finished worktree only when nothing runs from it and
it is clean or its pull request merged (uncommitted changes are archived first); its git-ignored files go with it. `maintenance.autoDiscover`
(off by default) reaches further. [Which checkouts it
maintains](./maintenance.md#which-checkouts-it-maintains) has the rules.
`stim doctor --discovered` reports how much build output such checkouts hold and the command
that adds their folder.

<PromptBox title="Find reclaimable checkouts">
{`Add my Developer folder to maintenance.managedFolders, run stim gc --dry-run, and tell me which discovered checkouts hold the most regenerable space and why each is kept or cleared.`}
</PromptBox>

## Archived workspaces

Removed workspaces keep their build history, logs and device replay as a
read-only archive. Open **Archived** in Stim Desktop or the phone app. Logs and
recordings can contain secrets. `stim gc` deletes archives past their retention
limits, and `--pressure critical` deletes the logs and recordings of every
archive. Retention is set in [settings](./settings.md).

## Agent detail

The agent reads `stim guide lifecycle` for the workflow and
`stim guide cleanup gc` for what removal and `gc` delete, keep and refuse.
