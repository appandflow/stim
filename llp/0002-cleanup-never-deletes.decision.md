# LLP 0002: What cleanup never deletes, and failing closed

**Type:** Decision
**Status:** Active
**Systems:** Cleanup
**Author:** Janic Duplessis / Claude
**Date:** 2026-11-12
**Related:** LLP 0001, LLP 0004

## Never deleted

At every level, maintenance, the pressure ladder and `stim gc` never delete:

- source: tracked files, and untracked files git does not ignore;
- uncommitted or unpushed work. A finished registered worktree with
  uncommitted files is archived under `$STIM_HOME/archive` before removal; a
  discovered one only when its pull request merged, and is kept otherwise
  (LLP 0004). Maintainer decision: "I think if a worktree has uncommitted files
  but is linked to a merged pr we should still clean it up", 2026-12-25
  ([#7678](https://github.com/appandflow/stim/issues/7678)). Such work keeps the
  checkout, not its regenerable folders: the dependencies and build outputs of a dirty or
  unpushed worktree follow the dormant rules like any other (#7429);
- anything building, driven, leased, hosted, or pinned with `maintenance.keep`,
  except that a session on another machine does not keep an idle linked
  worktree's marked root Cargo `target/` or `apps/*/.build` in rung 1 at high or
  critical. The app runs there from its own copy. The session, its placement and
  the worktree stay, and a placement that cannot be read keeps everything.
  Maintainer decision: "sounds good lets go with that", 2026-12-23, on the
  recommendation to accept this exception (#7576);
- simulators and emulators a person created (`AGENTS.md`, invariant 2);
- the dependencies (`node_modules` and Pods) of a source (main) checkout,
  except after `idle.sourceDormantDays` without activity or, for a large tree,
  under disk pressure (`min(5 days, idle.sourceDormantDays)` at high,
  `min(1 day, idle.sourceDormantDays)` at critical), and always after every
  linked worktree's (LLP 0001, the main checkout goes last).

Only git-ignored regenerable directories go: a real directory inside the
checkout whose files git ignores, with no tracked or unignored file, not reached
through a link, and not a mount point. When the dormant reduction deletes a
recognised Cargo `target/`, it counts as one regenerable directory, apart from
a `deploy/` folder holding a Solana `*-keypair.json` (LLP 0005). Removing a
finished linked worktree also deletes all of its git-ignored files, which are
disposable state (LLP 0004).

Reason: everything Stim deletes must come back by rebuilding or reinstalling.
Work a person made cannot. The git-ignored files of a finished linked worktree
are the exception the maintainer accepted: "I think new rule should just be
anything gitignored outside the main checkout is diposable state", 2026-11-28
([#6643 comment](https://github.com/appandflow/stim/issues/6643#issuecomment-7245188583)).

## Build outputs outside the fixed names

Besides the fixed names (`android/app/build`, `android/build`,
`android/.gradle`, `.build`) and the discovered Android `.cxx`, `.dd` and Cargo
`target/`, these count as build output of an app root (a workspace, a checkout,
and each folder directly in its `apps` and `packages`). They go under the
checks above and the same idle rules, in-use holds and ladder rungs as the
other build outputs:

- the `build` and `.cxx` of a Gradle module: a folder directly in the root or
  in its `android/` that holds `build.gradle` or `build.gradle.kts`, such as
  React Native's `ReactAndroid`;
- in the `build` folder beside an `.xcodeproj` or `.xcworkspace`, at the root or
  in `ios/`: a folder laid out as DerivedData, and the entries xcodebuild writes
  there (`Build` when it holds `Products` or `Intermediates.noindex`,
  `Index.noindex`, `ModuleCache.noindex`, `CompilationCache.noindex`,
  `SDKExplicitPrecompiledModules`). Each entry is recognised by itself, not by
  its siblings, so deleting one leaves the others recognised. The `build`
  folder itself stays: `pod install` writes React Native's codegen output and
  podspec facades there, and only `pod install` recreates them (#4440);
- a Next.js `.next`, whole, beside a `next.config.*` or a `package.json` that
  declares `next`, at the root or in a folder directly in it. Like a SwiftPM
  `.build` and a Cargo `target/`, it stays while a process runs from or works
  in its app: `next dev` and `next start` run outside Stim and keep writing it.

Being dirty or unpushed adds no rule here (Never deleted).

Reason: a disk audit (#7437) found gitignored output that no report listed: a
React Native checkout's `ReactAndroid/.cxx` (6.8 GB) and `ReactAndroid/build`
(3.4 GB), 2.1 GB of DerivedData in `rn-tester/build/derived`, an example app's
`ios/build` (1.6 GB, 1.5 GB of it in the xcodebuild entries above), and several
GB of `.next` in each checkout of one Next.js app. `.next` goes whole because
Next 16's `next dev` writes most of it outside `.next/cache` (3.0 GB in
`.next/dev` against 257 MB in `.next/cache` in one checkout).

Maintainer decision: "Start work on all those, as well as any bugs that causes
disk space that should be reclaimable", 2026-12-17
([#7460](https://github.com/appandflow/stim/issues/7460)). Which layouts count,
`.next` whole and the xcodebuild entry list were chosen by the pull request for
#7460, not the maintainer.

## Build outputs a repository declares

`worktree.outputs` in `.stim.json` lists folders the project's own scripts build
into, relative to the repository root. Stim deletes them with the other build
outputs of a checkout: in rung 1, in the dormant reduction and in `stim gc`,
under the same idle rules, locks and in-use holds. So an idle worktree goes down
to its source, and what remains besides is what nobody declared, such as `.env`.

A declared folder goes only when it is a real folder inside the checkout, no
part of its path is a link, git ignores every file in it and git tracks none.
Otherwise it stays and the report says why. An entry that does not exist is
skipped. Since a script can write the folder from anywhere in the project, it
also stays while a process runs from or works anywhere in the checkout, and
while a top-level entry in it is as recent as the rule for a SwiftPM `.build`,
whatever the folder is called.

An entry is refused when it is, holds or lies inside a dependency tree
(`node_modules`, `Pods`), a Cargo `target/` or a folder with its own `.git`.
Those have their own rules: the restore of dependencies, the rescue of patch
folders and keypairs, and the work in another checkout that this one's git cannot
see. The folder is searched for them again right before the delete. An entry in a
project only a plugin recognises is refused too
([LLP 0004](./0004-discovered-checkouts.decision.md#plugin-folders-get-only-their-declared-build-output)).

An app inside a repository is often the only registered workspace, and the root
is then no candidate of its own. So the dormant reduction of an app also takes
the declared folders outside it, when no other registered app holds them and
every other registered app in the checkout is as idle. It already reads the
activity of the whole checkout. Rung 1 reads less, so it leaves those folders.

Every worktree uses the list in the main checkout's `.stim.json`, as it is on
disk there. An idle worktree usually predates the list, and its own older file
would keep its outputs for good. The cost is that a list added on a branch does
nothing until the main checkout has it. `stim settings` reads and writes that
same file from every worktree. The hourly step works from saved marks, and the
mark of an idle checkout lasts a day, so it marks a checkout again when that file
is newer than its mark. A checkout whose git folder is not
`<main>/.git/worktrees/<name>`, such as a submodule, reads its own file.

There are no patterns: a list of folders can be read and checked entry by entry.

Maintainer decision: "Can they be reduced to source only, like all build output
deleted" ([#7652](https://github.com/appandflow/stim/issues/7652)). The setting's
name, reading it from the main checkout and the process and recent-write rules
were chosen by the pull request for #7652, not the maintainer.

## Build output in a checkout apps link to

An app can build against a source checkout outside its project, as an Exact app
does against a local Exact checkout, and its builds leave output there. The
project's plugin names that checkout and the output folders in it
([LLP 0023](./0023-public-api.decision.md#project-plugin-output-members)). The
dormant reduction deletes those folders and nothing else there: the checkout,
its source and its branches stay.

Several apps can link to one checkout. So a folder goes only when every
registered app that links to the checkout, every registered app inside it and
the checkout itself have been idle for `idle.dormantDays` by the full evidence,
and their native-run claims are all held for the delete. Each registered app
must also be one of the idle workspaces of that pass, so an app whose simulator
runs keeps the folders, and an app registered during the pass keeps them until
the next one. An app of that plugin
whose link cannot be read may use any checkout, so it counts as linking to all
of them: it keeps their output until it is idle too, and `stim gc` names it. An
app whose link names a path that does not exist links to nothing. The checks of
a folder a repository declares apply, except that a SwiftPM `.build` may hold
SwiftPM's own clean clones.

`target/` and `node_modules` in the checkout stay, and so do caches shared by
all apps, such as `~/.cache/exact`. A `git worktree lock` on the checkout does
not keep its build output.

Maintainer decision: "Ideally stim exact plugin can handle the fork link and
clean its build output when apps are idle for a while", 2026-12-25
([#7660](https://github.com/appandflow/stim/issues/7660)). Which folders go, the
rule for an unreadable link and leaving out the shared caches were chosen by the
pull request for #7660, not the maintainer.

## Rescue copies

Two things in folders cleanup deletes cannot come back by rebuilding or
reinstalling: a `pnpm patch` edit folder in a node_modules `.pnpm_patches`, and
a Solana `*-keypair.json` in a Cargo `target/`. Before maintenance or
`stim gc` deletes a node_modules or removes a finished or discovered worktree,
Stim copies them to
`$STIM_HOME/rescued/<workspace id>/<time>/`, at their paths relative to the
checkout, with a `manifest.json` naming each source path, its size and the
time. Then the delete goes ahead.

- What is copied: for a node_modules delete, every file of its
  `.pnpm_patches` (the edit folders and `state.json`, so `pnpm patch-commit`
  still finds an edit after a restore, including one made with
  `pnpm patch --edit-dir` elsewhere).
  For a worktree removal, one walk of the whole worktree skips `.git`, looks into each node_modules only
  for its `.pnpm_patches` as above, and copies every `*-keypair.json` in any
  letter case anywhere else. A keypair-named fixture is copied too, which costs
  little. The walk took 190 to 310 ms on three checkouts of 28,000 to 33,000
  entries outside node_modules and `.git`, one with a 6.6 GB Cargo `target/`.
- Only plain files are copied, as clones where the volume supports them, with
  no size limit. Links are neither followed nor copied: a linked `target/` or
  node_modules is removed as a link, as before.
- A search or copy that fails or does not finish in 30 s through the bounded
  reader keeps the folder or worktree, with the reason, and removes the partial
  copy. The worktree walk skips the root `.git` entry and keeps the whole
  worktree if it finds a nested `.git` directory or gitfile outside
  node_modules. The nested checkout can hold local work the outer checkout's
  Git status does not see. The exception is a clean, detached SwiftPM clone
  under an ignored `.build/checkouts/` at its recorded dependency revision,
  without local branch or stash commits beyond HEAD and remote history.
  SwiftPM fetches tags outside that history, so tags alone do not block
  removal. A build-only sweep keeps protected files in place (#7335).
- Each rescue gets its own new folder; the store is created when missing.
- `stim gc` removes rescued copies older than 30 days, lists what it copied in
  that run (`rescued` in `--json`), and `stim doctor` lists every rescued copy
  with its source and age, so an agent restores a file by copying it back.
- Cargo `target/` deletes themselves go through one remover that never unlinks
  a `*-keypair.json` (LLP 0005), so they copy nothing.

The maintainer chose this in the coordinating session on 2026-11-20, answering
"Rescue copies" to the question of rescuing protected items before deleting
instead of detecting committed patches. The 30 days is the coordinator's
choice, a constant in the code rather than a setting.

The copy handles the layouts a regular project has and nothing more. A hold
for an unusual layout kept a folder for good, while what copying anyway can
lose is limited to layouts a regular project does not have, such as a keypair
on another volume mounted inside the worktree.

Not covered:

- a keypair inside a node_modules, which an install restores;
- build folders other than Cargo targets, which are deleted with a plain
  recursive delete;
- `stim worktree remove`, which is explicit and runs none of these checks;
- rescued copies made by the background maintenance pass expire only when a
  `stim gc` runs.

## Edits git status does not show

A registered worktree counts as having uncommitted work, so `stim worktree
remove` refuses and the sweep keeps it, or archives it first when finished,
when:

- `project.pbxproj` has any change;
- `Podfile.lock` has a change that is not proven `pod install` output: proven
  means `Pods/Manifest.lock` has the same text, or gc deleted `Pods` while the
  two matched and the lock still has the hash gc recorded;
- a tracked file is marked `assume-unchanged`, or `skip-worktree` with the file
  on disk. A sparse checkout alone does not count.

Reason: Stim cannot tell what `pod install` wrote into a project file from a hand
edit, and a file hidden from `git status` hides its edit too, so removal would
lose work silently.

Chosen by the coordinator and the reviews of #5519 and #5526, not by the
maintainer.

## Edits inside dependency folders are not kept

Maintenance and `stim gc` delete a node_modules or Pods folder, and a finished
or discovered worktree with it, without looking for edits made inside. This
holds for every checkout whose dependencies they clean, a source checkout and a
discovered one included (LLP 0004 says when an auto-found checkout's stay). The
other holds still apply, and a
`pnpm patch` edit folder is copied aside first (Rescue copies). A library fix
lasts only as a committed patch, which `stim guide agent` and `guide cleanup`
say.

Reason: detection read file times, which cannot tell an install's slow or tool
written output from a hand edit. It kept folders for false positives and needed
a new rule for each tool, while a reinstall loses an unpatched edit anyway. The
detection of [#5581](https://github.com/appandflow/stim/issues/5581) is removed
([#6638](https://github.com/appandflow/stim/issues/6638)).

Maintainer decision: "I feel like its a bit of a rabit hole, what about we just always delete regenerable folders for stim managed projects only, and just add clear guidance in guide that those folder can be deleted and use patches", 2026-11-28.

Maintainer decision: "Do it", 2026-11-28, accepting the plan in #6638.

Maintainer decision: "Remove everywhere (Recommended)", 2026-11-28, answering
whether this includes discovered checkouts
([comment](https://github.com/appandflow/stim/issues/6638#issuecomment-7241913025)).

## Machine-wide deletion refuses in a scoped home

Deleting an unused iOS simulator runtime, Xcode's DerivedData and test clones
(LLP 0003, LLP 0013) and rung 9 (LLP 0003) act on the whole machine, not on one
Stim home. They do nothing in a home that `STIM_HOME` scopes, and under the
test runner while the real process executor is active.

Reason: a scoped home is a test or scratch home, and its runs must not delete
the real machine's runtimes or tool caches.

## Runtimes: the one exception to ownership

An unused simulator runtime is the exception to device ownership. A runtime
stays if any simulator on the machine uses it, simctl lacks its runtime
identifier or does not mark it deletable, a project's `ios.runtime` pins it,
or it shares the major version of the active Xcode's simulator SDK. Recency
scales with disk pressure (#7508): at `normal`, at least 14 days (or
`maintenance.olderThanDays` when larger); at `high`, 3 days; at `critical`,
1 day. Setting `maintenance.olderThanDays` to zero disables runtime deletion.
When simctl omits `lastUsedAt` (for images downloaded before simctl recorded
use), Stim falls back to the runtime disk image's filesystem `birthtime`/`mtime`
(`parentImagePath`, `path`, `runtimeBundlePath`, `mountPath`) instead of
treating its age as unknown forever. An image whose age is still unreadable on
disk stays at normal and goes under disk pressure. If every installed runtime
would otherwise be removed, keep the newest. Recheck these conditions before
each deletion.

The SDK and recency checks avoid making the active Xcode or a recently used
workflow download a runtime again. Keeping at least one installed image
leaves a runtime available for new simulators. [Runtime safeguards](https://github.com/appandflow/stim/pull/5540).

Maintainer decision: "Yes delete old runtimes", 2026-11-11.

Maintainer decision: "Can GC delete the unsused runtimes too?", 2026-12-18,
quoted on [#7508](https://github.com/appandflow/stim/issues/7508#issuecomment-7850351873).

Maintainer decision: "I wonder if we should simplify some rules where disk
pressure just changes how recently used things that are going to be deleted
can be. So if we take old runtimes for example, lets say at normal pressure
we delete after 14 days, high 3, and critical 1", 2026-12-18, quoted on
[#7508](https://github.com/appandflow/stim/issues/7508#issuecomment-7850351873).

Under disk pressure an unknown last use no longer keeps a runtime. At high and
critical, ladder rung 6 also deletes a runtime that simctl records no use of,
when every other keep above still holds: no simulator uses it, no pin, a
different major version from the active SDK, deletable, and not the last one.
simctl records no `lastUsedAt` for images added before it began recording
use, so without this rule such a runtime stays forever. The deletion carries
its level, so the recheck before `simctl runtime delete` applies the same rule.

A runtime that `xcrun simctl list runtimes` shows but `xcrun simctl runtime
list` does not is not a registered image, and `simctl runtime delete` cannot
name it by build, runtime identifier or bundle. Stim reports it, sized from the
MobileAsset whose `Info.plist` names its build, and never deletes it.
`xcrun simctl runtime scan-and-mount` would register it, but registers and
verifies every other leftover on the machine too, and macOS keeps the files of
some of them after another delete
([#7661](https://github.com/appandflow/stim/issues/7661)). macOS mounts the
downloads it still has when its disk image service starts
([purge-app#291](https://github.com/jithin-sabu/purge-app/pull/291)), so a
leftover can be registered again after a restart, and then the usual rules
apply to it.

`simctl runtime delete` can exit 0 while macOS keeps the runtime's MobileAsset
folder, which System Integrity Protection guards. So Stim waits up to 10
seconds after a delete for that folder to go, and counts bytes as freed only
once it is gone. A folder that stays is recorded by name in
`gc/runtime-survivors.json` with the OS release, and passes on that release do
not delete its runtime again. A folder whose build simctl does not list gets one
report line with its size, whoever deleted the runtime.

The dyld shared caches under `/Library/Developer/CoreSimulator/Caches/dyld` of
runtimes no longer installed are owned by root, so Stim reports them with the
command a person runs.

Maintainer decision: "Start work on all those, as well as any bugs that causes
disk space that should be reclaimable", 2026-12-17, on #7445. The tracking
issue #7437 proposed the pressure rule. The quote approves the work, not the
rule: the high level as its threshold and the report-only handling were chosen
by the implementer of #7445.

## Fail closed

When Stim cannot establish a fact a deletion depends on, it keeps the item and
says why. A failed device or runtime listing plans nothing. Unreadable
activity evidence, an unreadable process list, an unparseable ledger, or a
path on a volume that may be unmounted keeps the item (`AGENTS.md`,
invariant 8). A runtime deletion that cannot read the SDK version or a
project's settings deletes no runtime and reports why under "Needs a person".

Reason: a wrong keep costs space until the next pass; a wrong delete loses
work or breaks a build in progress. For regenerable build output, a build that
starts after the last check is the accepted exception: it loses that output and
rebuilds (LLP 0005, The loss budget for regenerable build output).

## A detached HEAD is finished only by a merged pull request

A linked worktree with a detached HEAD has no branch whose pull request or
deleted upstream could cover its unpushed commits. Maintenance, `stim gc` and
`stim worktree remove` look up the pull requests GitHub associates with the
HEAD commit, in the same `gh api graphql` call per repository as the branch
lookups. Its unpushed commits stop blocking only when a merged pull request of
the same repository has HEAD as its head, or a head that contains HEAD by a
local ancestry check. An open or closed pull request, one that only includes
the commit, one of another repository, an unknown commit, and a failed lookup
waive nothing. Removal still requires HEAD to be unchanged under the removal
locks. The cache entry of a detached one records a null branch, so a dry run
says "not checked" until an acting pass has looked.

A worktree on a branch whose name finds no pull request goes by the same commit
rule: a review or rebase checkout often names its local branch otherwise
(#7678). Any pull request the name does find wins over the commit: when one is
open, or git cannot place its head relative to HEAD, the commit is not used.

The commit counts only when git says the local `origin/HEAD` does not contain
HEAD, so a repository without `origin/HEAD` gets no answer by commit. After a merge that keeps
the commits, new work started from the default branch can have the pull
request's own head as HEAD.

A detached worktree whose content reached the default branch by patch id, with
no such pull request, stays kept: removal would leave its commits unreachable,
so the person decides.

[Issue #6645](https://github.com/appandflow/stim/issues/6645), [comment](https://github.com/appandflow/stim/issues/6645#issuecomment-7246140950)

Maintainer decision: "use your recs for rest and git it merged", 2026-11-28

## Links

- Issues: #5492, #5512, #5520, #5581, #6638, #6645, #7437, #7460, #7678. Pull requests: #5514, #5519, #5526, #5615.
- Code: `packages/stim-cli/src/stimd/passes/runtimes.ts` (`planRuntimes`),
  `packages/stim-cli/src/stimd/passes/unowned.ts` (`machineCleanupRefusal`),
  `packages/stim-cli/src/commands/worktree.ts` (`provenPodChurn`),
  `packages/stim-cli/src/workspace/hidden-edits.ts`,
  `packages/stim-cli/src/workspace/rescue.ts`,
  `packages/stim-cli/src/workspace/regenerable-dirs.ts`,
  `packages/stim-cli/src/workspace/pull-request.ts` (`selectCommitPullRequestAsync`).

## Kept worktrees are listed, never acted on

List and doctor report what cleanup keeps and its real size; they delete nothing.
Sizes come from saved whole-worktree measures: private bytes for real size,
allocated bytes for apparent size. Real size is unknown when private bytes
cannot be counted. Neither includes Stim workspace data outside the checkout.
Old is 30 days idle; large is 1 GiB real.
Doctor reports one note from saved verdicts and measures only, stating their
age; it never measures or runs the check. List and doctor describe removals
disabled by `maintenance.removeFinishedWorktrees` or
`maintenance.removeIdleWorktrees`, and idle removals while
`maintenance.olderThanDays` is 0, as kept with reason `removal-off`.

[Issue #6365](https://github.com/appandflow/stim/issues/6365)

Maintainer decision: "Another thing that I don't know if we do would be to warn about worktrees that cannot be deleted, once in a while maybe in doctor?", 2026-11-25

Maintainer decision: "Esp if pas certain size / age", 2026-11-25

Maintainer decision: "Lets start with surfacing in doc, can we also add a command in stim worktrees that could list them and surface old / large", 2026-11-25

Maintainer decision: "Can doctor also have a summary of all the worktrees with the list to know total that could be reclaimed, also is it per project? Can it also be machine wide?", 2026-11-25
