# LLP 0005: Cargo target directories

**Type:** Decision
**Status:** Active
**Systems:** Cleanup, Exact
**Author:** Janic Duplessis / Claude
**Date:** 2026-11-12
**Related:** LLP 0001, LLP 0004, LLP 0007

## Which targets Stim manages

Stim recognises three kinds of Cargo `target/`: an Exact app's, beside
`exact.mjs`; one at a checkout root whose `CACHEDIR.TAG` starts with the
standard signature line; and one at a checkout root beside `Cargo.toml`, with
no such tag, that holds files only Cargo writes: a `.rustc_info.json` at its
root, or a direct child profile. A profile is a directory that holds
`.fingerprint`, or a `.cargo-lock` file and `build/`: since 1.100 Cargo writes each
unit as `build/<package>/<hash>/` and no `.fingerprint` (#7629). Stim's own `.stim-*`
directories never count as that evidence. All three count in a registered
workspace and in a discovered checkout (LLP 0004), and all three get the size
cap and the pressure trims below.

Only the first two are listed as build output. Two steps delete a `target/`
whole: the idle stage, for an idle workspace whose dev server or devices it
stops, deletes one of the first two, and the dormant reduction (below) deletes
any of the three. Before that the idle stage checks that its worktree is not locked
with `git worktree lock`, and that the directory is real, inside its checkout, not a
mount point, holds no file git tracks and only files git ignores; and that no
other process runs from or works in the app. It then removes it through the
Cargo delete (One remover, below), under the target's Cargo locks, as the
dormant reduction does without its use dating; so does the build-output pass of
the maintenance lane for a recognised `target/`. The trims run the git, link and mount checks but not the whole-app
process check; instead they keep each path a process executes from or holds
open and each profile whose lock a build holds (below).

Ladder rung 1, for a checkout with nothing running, leaves a `target/` to the
trim of rung 3, except in a registered Stim workspace, where it deletes a
recognised one whole through the Cargo delete, and in an idle linked worktree
under disk pressure, where rung 1 takes a marked root target of any of the three
kinds through that same remover. At measured pressure both wait 2 idle hours
at high or 2 minutes at critical (#7335, #7508, #7653, LLP 0001).

Maintainer decision: "Yes leys have same rules for cargo as exact", 2026-11-19
(#5958). Reason for the third kind: a Cargo `target/` can lack the root tag.
On the maintainer's MacBook on 2026-11-19, 3 of the 7 `~/.exact/exact2`
worktrees with a `target/` had none, among them an 18 GB and a 31 GB one. Both
held `.rustc_info.json` and a profile with `.fingerprint`, and one carried the
tag only in `target/wasm32-unknown-unknown/`. The check takes only Cargo's own
files as evidence, so a project's `target/` folder that Cargo never wrote stays
out. A `CACHEDIR.TAG` in a child is not evidence: it is a generic standard any
tool may write. Reason the third kind is never listed as build output: such a
`target/` can also hold another tool's output, as Exact's `bake/` and `web/`
are, and Cargo's files in it do not show the rest is build output, so the idle
stage leaves it and the trims remove only Cargo's profiles from it. The dormant
reduction and critical linked-worktree sweep can delete it whole.

A project type can declare its own `target/` as data (`outputs`, LLP 0023,
Project plugin manifest data): a project plugin does, as the `exact` plugin
does for an Exact app, from the manifest of each plugin `plugins` turns on
and, for every plugin of this repository, installed or not, from Stim's copy
of its outputs in `known-plugins.ts`, which an install adds to but never
removes. A declared output
with `deletedWhole` beside its `beside` files is the first kind above, listed
as build output; its `keptFiles`, `unenteredDirs` and `notProfiles` join the
remover's rules for every `target/`, and a `target/` holding one of its
`ownedEntries` with no project beside it stays whole, as Exact's does. A
plugin's use records and cleaner are code in its module (LLP 0023, Project
plugin output members). For a plugin `plugins` names, the trims, the use
dating and every whole delete read a `target/` holding its `useRecord`
through its `outputUse` (a whole delete that dates no other use keeps it
after a recorded use within a day), and
the whole delete of its declared output beside its project goes to its
`cleanOutput` as Exact's goes to Exact's cleaner (Exact apps clean through
Exact, below); a module that fails keeps the `target/`. For any other plugin
Stim loads no code, so that output is kept whole by the whole delete instead
of going to the remover or to a cleaner, and a `target/` holding its
`useRecord` is kept by the trims and by every whole delete, with or without
the use dating. A project type's cleaner gets a `target/` only when that type
declares an output of that folder's name beside the app, the app declares one
of its `packageDependencies`, and, unless a known plugin's row claims the folder, no earlier plugin serves the app (LLP 0023,
Project plugin detection); otherwise the folder stays whole. In a folder recognised only through a plugin manifest, Stim finds no
Cargo `target/` by itself: only the outputs the manifest declares count
(LLP 0004, Plugin folders get only their declared build output).
Maintainer decision: "Yes, manifests only", 2026-11-30
([comment](https://github.com/appandflow/stim/issues/6599#issuecomment-7296167367)),
whose chosen option reads "Cleanup, discovery and refusal hints use the
shipped manifests whether or not the plugin is enabled; no plugin code ever
runs unless enabled." Keeping a plugin's output whole until a plugin member
can clean it is a choice of the pull request for #6739; loading those members
only for a plugin `plugins` names is the coordinator's choice under the two
decisions below, made in the pull request for #6768.
Maintainer decision: "I think i am actually fine with machine wide processes
loading plugins, lets avoid when we can, but i don't want to keep stuff in
core from plugins", 2026-11-28
([comment](https://github.com/appandflow/stim/issues/6599#issuecomment-7247747494)).
Maintainer decision: "Accept all", 2026-11-28
([comment](https://github.com/appandflow/stim/issues/6599#issuecomment-7248276376)),
which accepted D9 as shown: "A disk-space request from another project's
build may lead stimd to load a plugin". So the pressure ladder a build's
headroom request starts may load a plugin's `outputUse` in stimd.

## The loss budget for regenerable build output

Regenerable build output (Cargo `incremental/`, stale profiles, workspace build
outputs) may be deleted while a build could start after the check; that build
rebuilds. Never covered: source, worktrees, dependency folders, and anything
Stim does not recognise. Stim still runs the checks this document lists right
before the delete and keeps the output when one of them shows use; the budget
covers only what starts after them. A Solana keypair in a `target/` is never
deleted (below).

Maintainer decision: "I agree lets do this and ur recommendations from prev
messages, also lets do the changes now that u flagged as after 2.0 id rather
delay than ship what we have", 2026-11-20 (#6025), whose list of decisions
states the budget in words that match the first two sentences of this section.

Chosen by the lane of #6025, not by the maintainer: stale target triples and
the dormant reduction's whole `target/` count as covered output, the way stale
profiles do; a command installed as a link into build output is such a later
use, since cleanup does not read PATH (LLP 0004, Cleanup does not read PATH); and
a review finding that a build or process starting after the check loses output
does not block a change to these deletes.

Reason: earlier maintainer decisions already accepted such windows ("ok",
2026-11-19, for a killed trim's staging, because everything it stages is
regenerable Cargo build output),
and Cargo's own `cargo clean` removes a whole target with no lock. Protecting
against the window drew a large share of the review findings on #5996 and #6013.

## The dormant reduction deletes an idle target whole

The dormant reduction (`stim gc` and the daemon's hourly step) deletes every
recognised `target/` whole, tagged, Exact app's and untagged alike, in a
workspace or discovered checkout that has had no activity for
`idle.dormantDays` by the full evidence, and whose worktree is not locked with
`git worktree lock`: every top-level entry but a `deploy/` directory holding a
`*-keypair.json`, a symbolic link and Cargo's `CACHEDIR.TAG`, and the `target/`
itself once nothing is left in it. The tag stays because Cargo writes it only
when it creates the `target/`, and a tagged `target/` with no `Cargo.toml`
beside it is recognised by the tag alone. It runs the idle stage's
checks above, the process check included, for all three kinds, then, under the
workspace's claims and checked again right before the delete: the workspace is
still idle and the directory is still a recognised `target/`. A path the plan took as a `target/` goes only
through the Cargo delete, never through the plain removal of other outputs.

The Cargo delete then keeps the whole `target/` when it is no longer
recognised, when it shows use within `idle.dormantDays` or that use cannot be
told, when a process executes from, works in or holds open any path in it, the
`target/` itself included, when a build holds a Cargo lock (below), or when,
checked once under the Cargo locks, the admitted path no longer names the
directory it admitted: not a directory, another device and inode, or another
canonical path. The trims run the same one check in each locked step, with the
identity the pressure and cap actions capture when they admit the target. An Exact app's
`target/` then goes to Exact's own cleaner instead (Exact apps clean through
Exact, below). Use means a modification time within that time, or one
that cannot be read, on the `target/` itself, on any top-level entry, on each
direct child of a top-level directory, or on a profile
directory and its `.fingerprint`, `deps`, `build` and `incremental`, or on the
`invoked.timestamp` Cargo 1.100 rewrites below `build/` for each unit it compiles,
since a rebuild can leave all the directories above unchanged; or a unit
stamp within that time in Exact's ledger. The times are read two levels down; a
file rewritten in place deeper inside, such as a Criterion baseline, does not
keep the `target/`, and a build that uses it rebuilds it under the loss budget.
A `target/` with no Cargo profile is dated the same way and has no
Cargo lock to take: its evidence is that dating and the one process read, and a
build that starts after them loses its output under the loss budget.

Then it takes every Cargo lock file of the `target/` that exists, a
`.cargo-lock`, `.cargo-build-lock` or `.cargo-artifact-lock` in a top-level
entry or a directory directly in one, exclusively and without waiting, and
removes each top-level entry in place through the one remover. A lock a build
holds keeps the whole `target/`. Lock files, keypairs and what stands on another
device stay, and so does the `target/` while anything is left in it; an entry
that holds only such files is not planned again. Sizes are measured before the
locks are taken. Report mode runs the checks
that need no lock, the use dating among them, and reports the size of what
would go, and gc names a `target/` it keeps and why. Stim's own deletes change
the `target/`'s modification time, so a `target/` a delete left part of looks
used for one more `idle.dormantDays`.

Maintainer decision: "lets full delete it instead of trim on idle", 2026-11-19
(#5979). Reason: a trim by profile left everything that is not a profile, such
as Exact's `clients/` and `web-js-modules/`, on an idle checkout, and left an
untagged `target/` at its full size. Reason the size cap and the pressure trims
stay trims: they also reach a `target/` in use.

Maintainer decision: "yea lets do that", 2026-11-19 (#5979), in reply to
"switch #5996 to that, full delete except Solana keypairs", after the worst
cases were listed: Solana keypairs, Exact's receipts and development tokens,
benchmark baselines and Cargo's reports. A `deploy/` directory holding a
`*-keypair.json`, or one that cannot be read to tell, stays because Solana's `cargo build-sbf` and Anchor keep a
program's private key there, and a new key is a new program ID. Everything else
in an idle `target/` goes; for an Exact app's `target/`, Exact's cleaner
decides instead and keeps its records (below). A top-level symbolic link
stays. Deeper in, the remover unlinks a link without following it, except one
named `*-keypair.json` (any case), which it leaves like a keypair file; what a
link points at stays where it is, and no link, whatever its name, keeps the
rest of the `target/`. The maintainer chose this in the coordinating
session on 2026-11-20, answering "Drop them" to removing the walk that kept a
`target/` holding such a link, after an audit found no tool that writes one.
Anywhere else the
remover never unlinks a `*-keypair.json`: a debug-only `cargo build-sbf --debug`
writes the key under `deploy/debug/`, and `--sbf-out-dir` can put it in any
folder. A dry run leaves an entry that would keep only such files out of the
size it reports. An
earlier version deleted only entries recognised as Cargo or Exact build
output; it freed almost nothing from Exact app targets, whose size sits in
folders that also hold records.

Known limit: the remover does not enter a directory on another device, but a
Linux bind mount keeps the device number of the volume it exposes, so a bind
mount inside a `target/` is entered and what it exposes can go.

Known limit: the process checks see a path in the `target/` only when a process
runs from it, works in it, holds a file in it open or names it absolutely on
its command line. A process whose working directory is outside the checkout
and that names the `target/` only by a relative path, such as a static file
server for `target/doc` started from elsewhere, is not seen, and its files can
go while it serves them.

Chosen by the coordinator and the reviews of #5996, not by the maintainer: the
use dating. Reason: the idle evidence skips
writes in a `target/` git ignores, so a build that ran without a source edit
shows only in the target's own times; two levels of times are what a check that
must not walk a large `target/` can read, and on this Mac most Exact app targets
hold no Cargo profile at all.

## A new worktree takes a sibling's debug build

`stim worktree add` clones the ignored files of the source checkout. When that
leaves the new worktree with no `target/debug`, or one that holds only Cargo's
empty lock files, and a `Cargo.toml` stands at its root, it clones `target/debug`
from the linked worktree of the same repository where Cargo last built a unit.
The source checkout stays the source of everything else.

**Never reuse a unit built from files inside the checkout.** Before the clone
takes its place, Stim removes every unit of a package that has no `source` in the
`Cargo.lock` of either worktree: the workspace members and path dependencies,
with their fingerprints and build-script output. Cargo compiles those again.
Registry and git dependencies stay fresh.

Reason: Cargo compares modification times, not content. The new worktree's files
come from the source checkout or from Git, not from the sibling. With Cargo 1.97,
a sibling changed a crate and built; a new worktree with the source checkout's
older copy of that file and the sibling's `target/` got a fresh build that ran
the sibling's code. Cargo also does not check the checkout path that
`env!("CARGO_MANIFEST_DIR")` or a build script puts in its output. A crate
vendored in the checkout needs no removal: Cargo's fingerprint holds its absolute
path.

- Only `.fingerprint/`, `build/` and `deps/` of `debug` are cloned, with
  `CACHEDIR.TAG` and `.rustc_info.json` where Git ignores them. Incremental,
  release and cross-compile output stays behind.
- The clone runs while Stim holds the sibling's Cargo locks, taken as a trim
  takes them. A sibling whose lock a build holds is skipped, and the next most
  recent one is tried.
- The last build is the newest `invoked.timestamp`, which Cargo writes for each
  unit. A clone gives directories a new time.
- A sibling on another device, of another repository, without a readable
  `Cargo.lock`, or with a link in place of `target`, `target/debug` or a cloned
  part is not considered. Nothing is copied where a clone fails.
- The parts move into the new worktree's `target/debug` after a second check, so
  Stim never removes a lock file there. When a build started meanwhile, the clone
  goes.
- An exclude, or a project type's `notCopied`, that keeps `target/` out of a
  worktree keeps a sibling's out too.
- With no sibling that qualifies, the cost is a few file reads. No failure here
  fails the command: the output says why.

Known limits: a registry crate that compiles in `env!("OUT_DIR")` holds the
sibling's path. A crate replaced through the `paths` key of Cargo's configuration
keeps its registry `source` in `Cargo.lock`, so it is not removed.

Chosen by the coordinator under #7613, not by the maintainer: the rule above,
taking the most recent build with no comparison of commits, and only `debug`.

## The size cap

`maintenance.cargoTargetMaxGb` (default 25 GB) caps every recognised `target/`.
At normal pressure it trims only an idle `target/`: one no process uses any path
in and whose every Cargo lock Stim can take, which it then holds for the whole
trim; a used path or a busy lock keeps the whole `target/` until the next pass.
Under pressure (below) it reaches a `target/` in use. Over the cap, maintenance removes the profile and target-triple
directories no build wrote in the last day, then, if still over, the
`incremental/` directory of each remaining profile, largest first, until the
overage is covered; a stale step the trim already knows it will skip, a used
path or a profile with no `.cargo-lock`, does not count toward it. 0 means no cap
and no pressure trim either.

"Wrote in the last day" comes from directory modification times, the
`invoked.timestamp` of each unit in the layout of Cargo 1.100 and the unit
stamps in Exact's `.exact-sweep.json`, never from access times. Reason: reads
leave no trace on default APFS.

Under pressure only the paths a process executes from or holds open are kept,
and every profile whose `.cargo-lock`, `.cargo-build-lock` or
`.cargo-artifact-lock` a build holds, or that has no `.cargo-lock` to take. The
process list is read once per trim; an unreadable one keeps everything. Reason:
a single helper running from `target/exact-filesystem-tool/` must not keep a
150 GB `target/` whole when the disk is short.

Maintainer decision: "I agree lets do this and ur recommendations from prev
messages, also lets do the changes now that u flagged as after 2.0 id rather
delay than ship what we have", 2026-11-20 (#6025), whose list of decisions says
the cap trims a target in use only under disk pressure and applies to idle
targets at normal. Chosen by the lane of #6025, not by the maintainer: idle
means the process and lock evidence above, the same evidence that keeps a path
or profile under pressure.

At normal pressure, each size scan measures every registered target and at most
6 discovered ones, the least recently measured first, so every target is reached
within a few scans. Under high or critical disk pressure, that 6-per-scan cap is
lifted so every discovered target is measured in one scan (#7508).

Maintainer decision: "But generally everything stim tracks should be subject to
deletion", 2026-12-18, quoted on
[#7508](https://github.com/appandflow/stim/issues/7508#issuecomment-7850351873).

At normal, the cap is planned at the hourly size scan, and hourly on its own
while host load defers that scan; the size scan itself runs after at most 3 hours of
deferral. Reason: agents build under load, which is when `target/` grows
fastest.

The 25 GB default and the mechanics above were chosen by the coordinator and
the reviews of #5518, #5527 and #5539, not by the maintainer.

## Pressure tightens the cap

The level of the volume holding a `target/` tightens the cap, whatever its
size:

- high and critical: every recognised `target/` loses all stale profiles and
  all `incremental/` data.

The pressure trim needs no byte count, so it never waits for a size scan, a
`du` or host load (LLP 0001, Pressure acts without waiting for measurement or
load). The pressure ladder, the daemon's and the one a build command runs before it
builds, plans it from folder structure, lock files
and Exact's ledger at the end of rung 3, after the shared caches, and runs it
largest target first by its last recorded size (LLP 0001, The ladder runs by
yield); the daemon runs it at most every 10 minutes at high, or sooner once
the volume's free space falls 256 MB below where it was before the last trim
(LLP 0001, Pressure acts without waiting for measurement or load), a command
once, and a command leaves its own workspace's `target/` alone. An acting `stim gc` runs it
before it measures anything. It reports the bytes the trim removed. Cap 0,
`maintenance.keep` and the lock, `lsof` and `ps` checks apply unchanged. Two
Stims that trim the same `target/` at once need no claim: each takes the Cargo
locks it deletes under, and the remover counts a path already gone as removed.
Under a headroom deadline the trim stops between steps; at high and
critical it measures nothing before removing, and reports the free space it gained of the
target's own volume, or 0 when either sample is missing. The deadline stop, the
free-space report and the absence of a per-run limit on targets were chosen by
the coordinator and the reviews of #5763, not by the maintainer.

Maintainer decision: "we def should not have to wait on full disk measurement
to be able to remove caches", 2026-11-14.

Maintainer decision: "Lets make sure that if disk space is low we do any needed
measurement right away since disk space is prio over cpu use", 2026-11-14.

Reason: Cargo keeps every old build of a crate, so a `target/` in daily use
grows without bound, and a checkout in use is never cleared by the idle rules.

Maintainer decision: "yes lets do this", 2026-11-12, in answer to the proposal
to tighten the cap under pressure. Not decided: whether
`stim gc --pressure critical` clears the whole `target/` of a checkout in use.

The critical level no longer removes Exact's idle build units: the list of
decisions in #6025 removes that sweep.

## One remover

Every deletion of Cargo build output, the trims, the dormant reduction, the idle
stage and the build-output pass, goes through one remover,
except an Exact app's whole `target/` (below). It deletes in place, deepest first: a symbolic link is unlinked and never followed,
a directory on a device other than the `target/`'s and Exact's
`.apple-cargo-locks/` are not entered, a lock file Cargo or Exact takes
(`.cargo-lock`, `.cargo-build-lock`, `.cargo-artifact-lock`,
`.exact-sweep.json.lock`) and a `*-keypair.json` (any case) are never unlinked,
and a directory goes once it is empty. In a profile it empties `.fingerprint`
first and removes the empty directory last. Emptying it first makes a build
after a delete stopped part way rebuild every unit and rerun its build scripts:
with a fingerprint kept and a build script's `OUT_DIR` file gone, Cargo 1.97
recompiles the library without running the script again and fails, while with
`.fingerprint` empty it rebuilds cleanly. Keeping the empty directory to the end
keeps such a profile listed, so a later trim removes the rest. Chosen by the
review of #6032, not by the maintainer. In the layout of Cargo 1.100, which fails
the same way, each unit's `fingerprint/` goes before its other files and the
profile's `build/` goes last (#7629). A
path already gone counts as removed. What it left for those rules is reported,
lock files aside.

Threat model: cleanup guards against builds, a moved or replaced `target/` and
crashes; it does not guard against a process of the same user that swaps
directories inside a `target/` during a delete. The maintainer chose this in
the coordinating session of #6025 on 2026-11-20, answering "Sign it" to that
statement. The links it once named, a link named `deploy` or `*-keypair.json`,
are out of it since the "Drop them" decision above; regular keypair files are
still never deleted. So the remover checks the admitted `target/` itself (path,
device and inode) once under the locks, before a delete or a trim step removes
anything, but not each unlink: Node offers no `openat` or `unlinkat`, and a
`realpath` per unlink cost a large trim more than half its time while leaving a
window anyway. The structural fix, deletes anchored to the checked directory,
comes with the delete child of the GC redesign.

Each trim step takes the Cargo locks of the profiles it deletes from, the lock
files that exist and never a new one, exclusively and without waiting, through
`flock` (Perl on macOS and Linux), and deletes while it holds them. A build that
starts meanwhile waits for the delete, as it waits for another Cargo, and then
rebuilds. A profile with no `.cargo-lock` stays. On Windows, or when locking
cannot be verified, the profile stays. Sizes are measured before the
locks are taken.

Maintainer decision: "I agree lets do this and ur recommendations from prev
messages, also lets do the changes now that u flagged as after 2.0 id rather
delay than ship what we have", 2026-11-20 (#6025), whose list of decisions says
to delete in place under Cargo's own profile locks through one remover that
never follows links, crosses devices, or unlinks keypairs or lock files, and to
remove the staging, its markers and roll back. Reason: 38 of the 78 review
findings on #5996 and #6013 were in the staging, roll back, marker and full-disk
retry code itself; the loss budget above accepts the window that staging closed.

## Exact apps clean through Exact

The `exact` plugin's `outputUse` and `cleanOutput` implement this
section since Exact moved out of core
([#6738](https://github.com/appandflow/stim/issues/6738)), so it holds while
the plugin is installed. On a machine where it is not, the `target/` its
manifest declares stays whole (LLP 0023, Project plugin output members). The
cleaner's two commands share the 240 seconds of one `cleanOutput` call: 60 for
`bun exact.mjs help` and 170 for the clean, a choice of that pull request.

A whole delete of an Exact app's `target/` (beside `exact.mjs`), from the
dormant reduction, the idle stage or the build-output pass, runs Exact's own cleaner instead of the remover, after Stim's checks above and
one more: no process runs from or works in the app folder, since a dev server or
a running app holds no lock Exact could see. The call is fixed: `<bun>
<checkout>/scripts/sweep.mjs clean <app-dir> [--dry-run] --json`. The checkout is
the one the app's `exact.mjs` resolves (`EXACT`, else `EXACT2`, else the path its
launcher names), read from the last line of `bun exact.mjs help` (`Exact
checkout: <path> at <commit>`), run with the Bun the launcher pins; the cleaner
runs with the Bun the checkout's `package.json` pins (`packageManager`), both
from `~/.bun-<version>/bin/bun`. At the delete, after the use dating, a dry run
lists what goes, which Stim measures; the clean then removes it all or nothing
under Exact's own locks and leases. Planning and report mode never run the
cleaner: each run writes Exact's sweep files (`.exact-sweep.json`, its lock and
log) into the `target/`, which the use dating would read as use. They show
Stim's own listing of the `target/` instead, an upper bound of what Exact
removes. Exact keeps the records an app stores in its `target/`
(`traces/`, `web-receipts/`, `native-receipts/`, production builds) and any name
it does not know.

Stim protects what a regular Exact project keeps in a `target/` and cannot
rebuild, its records, and never hands an Exact app's `target/` to the remover:

- Any `exact.mjs` beside the `target/`, a file or a link, makes it an Exact app's,
  for discovery and for the delete alike.
- A Cargo `target/` holding Exact's files with no Exact app beside it (its ledger
  `.exact-sweep.json` or the ledger's lock, or a `web-receipts/`,
  `native-receipts/`, `receipts/` or `traces/` folder), such as a Cargo
  workspace's `target/` its Exact apps share, stays whole: no single app's
  cleaner owns it.
- Stim requires `version: 1` in the one JSON object the cleaner prints. A dry run
  without one keeps the `target/`. `busy` and `refused` keep it with Exact's
  reason; Stim trusts the paths Exact lists, as project code. After a keep without a removal, Stim does not ask Exact again about
  that `target/` for a day, in the running process, so hourly passes do not rerun
  `help` and the dry run.
- `failed` reports the action failed with what Exact had already removed. A
  clean that times out, crashes or prints no report fails the action too, with
  what it removed unknown, since Exact moves entries aside before it reports. A
  cleanup refusal from the process guard (LLP 0007) is reported, not turned
  into a keep.

The pressure trims of an Exact app's `target/` stay Stim's Cargo trims under the
profile locks, and the remover never enters `.apple-cargo-locks/` or unlinks
Exact's ledger lock; Exact's cleaner owns only the whole delete.

Stim runs the app's own `exact.mjs` and the cleaner it names without vetting
their code, during unattended cleanup too. The maintainer said in the
coordinating session on 2026-11-20: "I dont think this is really a problem,
stim security model assumes code is safe since I am pretty sure a lot of other
places could have similar problem".

Maintainer decision: "I agree lets do this and ur recommendations from prev
messages, also lets do the changes now that u flagged as after 2.0 id rather
delay than ship what we have", 2026-11-20 (#6025), whose list of decisions says
Exact apps call Exact's `scripts/sweep.mjs clean --json` (appandflow/exact#41)
instead of Stim's folder-name rules. This replaces Stim's own Exact rules for a
whole delete: the `.exact-sweep.json.lock` and `.apple-cargo-locks/` probes and
the full delete of Exact's records. Chosen by the lane of #6025, not by the
maintainer: resolving the checkout through `help`, the Bun pins, the dry run
before the clean, the day between asks, and keeping the `target/` in the cases
above. Following the maintainer's rule for cleanup findings (would a regular
project hit the case, and what is the worst that happens if Stim deletes
anyway), Stim does not guard the cleaner against a link in the `target/`, an
older checkout that reads `clean` as a folder to sweep, or a Cargo workspace
around the app: each costs at most regenerable build output. Apple-built Exact
apps always hold relative links from `swift build --scratch-path`, and Exact's
clean does not follow links.

## Godot projects clean through the Godot plugin

The `godot` plugin declares `.godot` beside `project.godot` as a whole-deleted
output, the first kind above, and its module gives `cleanOutput`. Stim never
deletes `.godot` whole. A whole delete of it, from the dormant reduction, the
idle stage, the build-output pass or `stim gc`, goes to that cleaner, which
removes only the real directories Godot rebuilds from the project's files:
`imported/` (the import cache), `exported/` (export-time conversions),
`shader_cache/` and `mono/` (C# build output). A link of one of those names
stays. `imported/` stays too when `project.godot`, or an `override.cfg`
beside it, mentions `reimport_missing_imported_files` anywhere, or either
file exists and cannot be read. With that setting off, Godot trusts its file
cache in `editor/` and does not rebuild a missing imported file, so an export
packs it empty and still succeeds (seen with Godot 4.7.2). Godot writes a
setting to `project.godot` only when it differs from its default, so the key
appearing almost always means it is off; the cleaner does not parse the value,
since Godot accepts spacing, comments and forms such as `=0` a parser would
miss. Everything else stays, among it `export_credentials.cfg`, where the
editor writes the export presets' keystore paths, users and passwords and the
script encryption key, which exist nowhere else, and `editor/`, the editor's
state. Without the plugin installed by Stim, and for a `godot` entry loaded
from a directory, Stim loads no code and the whole delete keeps `.godot`
(Which targets Stim manages, above). The trims find no Cargo profile in it and
remove nothing. The manifest sets no `notCopied`: a copied `.godot` imports
with no reimport in another folder, so warm keeps copying it.

Maintainer decision: "Cleanup and outputs", 2026-12-01, for the Godot plugin
([#6780](https://github.com/appandflow/stim/issues/6780)), with the module
member decision in LLP 0023 (Frozen and experimental plugin kinds), "Yes,
allow it", 2026-12-01, whose option unlocks "cleanup of `.godot/imported` and
caches while keeping `export_credentials.cfg` and editor state." Choices of the
pull request for #6780, not the maintainer's words: the four directory names,
keeping `imported/` whenever either file mentions the setting or cannot be read,
and declaring `.godot` whole-deleted so its delete reaches the cleaner rather
than nested outputs (`dir` sits directly in the project root). The cleaner
adds no check of its own for an open editor beyond Stim's process check before
a whole delete: following the maintainer's rule for cleanup findings, the worst
case is a reimport of regenerable output, since `imported/` stays wherever
Godot might not rebuild it.

## Leftovers of the staged trim

Earlier engines staged removals in `target/.stim-trimmed/` and kept what they
could not put back as `target/.stim-not-restored-*`. A trim or delete leaves
both out by their top-level name, without looking inside, and removes the rest
of the `target/` as usual; a `target/` holding nothing else is no longer
recognised. An interrupted older delete could have staged Exact receipts there,
which no rebuild restores. Exact's cleaner reads those folders as build output,
so an Exact app's `target/` that holds either is kept whole and the cleaner is
not asked. Chosen by the coordinator after the edge-case audit
of 2026-11-20 and the review of #6065, not by the maintainer.

## A full disk releases the reserve

Before a trim or a delete, and before the dormant reduction takes a workspace's
`native-run` and `metro-start` claims, Stim deletes its 1 MiB maintenance disk
reserve (`$STIM_HOME/maintenance/disk-reserve`, the file the maintenance pass
and an acting `stim gc` already keep) once when the volume it acts on has less
than 64 MiB free, so those claims and the unlinks, which can need space on
APFS, have room. For the dormant reduction that volume is the one holding the
workspace's directory under `$STIM_HOME` (or its nearest existing parent),
where the claims are written, not the checkout's. A run that released the reserve says so in its outcome. The
maintenance pass writes the reserve back at its end when there is room.

Reason: on 2026-11-19 at 23:01 UTC, with the maintainer's disk full, a rung 3
trim failed with `ENOSPC` creating `.stim-trimmed` and freed nothing (#6012),
and on a disk with no free bytes the claims fail first (#6016). The in-place
delete writes nothing before it frees, so one release up front replaces the
retry of each write.

Maintainer decision: "I agree lets do this and ur recommendations from prev
messages, also lets do the changes now that u flagged as after 2.0 id rather
delay than ship what we have", 2026-11-20 (#6025), whose list of decisions says
to release the disk reserve once up front. The 64 MiB threshold was chosen by
the lane of #6025, not by the maintainer.

## The shared Rust compiler cache

`stim test` and the Exact plugin can use `sccache` on the host that executes
the run (#7270). Stim skips the optimization when a Cargo wrapper is already
configured, when incremental compilation is explicitly enabled without
`SCCACHE_ALLOW_INCREMENTAL`, or when it cannot start the sccache server. When
Stim enables `sccache` and incremental compilation is neither explicitly
configured (`CARGO_INCREMENTAL`, `CARGO_BUILD_INCREMENTAL`, or
`[build] incremental`) nor allowed via `SCCACHE_ALLOW_INCREMENTAL`, Stim sets
`CARGO_INCREMENTAL=0` so Cargo's default dev/test incremental builds do not
bypass `sccache` (#7512). It preserves explicit
sccache storage and server settings. For default local storage it uses the
Stim home cache (LLP 0028) and a separate endpoint so a server using ordinary
sccache defaults does not take precedence over the Stim cache. Before
reusing a daemon, Stim checks the reported storage. If it differs or cannot
be verified, the build runs without Stim's wrapper. Offload jobs
use the host's shared cache, not their area's disposable Stim home.
Old sccache releases cannot distinguish a live server with zero requests from
a disconnected statistics query, so a run can skip caching if startup loses
the race with another run and there are still no recorded requests.

For its own cache Stim sets `SCCACHE_CACHE_PROC_MACROS=1` (#7615), unless the
environment or Cargo's `[env]` sets it. The key does not cover the system
libraries a procedural macro links, so custom storage, which machines may share,
keeps its settings. sccache before 0.22 ignores it.

**Worktrees do not share the workspace's own crates by default.** sccache 0.23
can leave the checkout's root out of the key (`SCCACHE_BASEDIRS_GIT_ROOT=true`).
A procedural macro that reads `CARGO_MANIFEST_DIR`, or a file below it, through
`std::env` and `std::fs` leaves no record in the dep-info, so nothing in the key
then separates two worktrees. In a debug build with `rust-embed` 8.14, and with a
small macro that reads a file, a worktree got the program with the other
worktree's content and no error. The absolute path in the key prevents that. It
also goes wrong without a procedural macro: Cargo makes a relative `[env]` path
absolute, and a crate that reads it with `env!` can get the other worktree's
path. A crate that keeps `OUT_DIR` as a path has the same problem
(mozilla/sccache#3208). So the guide does not recommend the option.

Chosen by the coordinator under #7615, not by the maintainer: no sharing by
default, and no detection of such macros.

The bootstrap has its own process group and no inherited output. The server
belongs to sccache, not to Stim or the test slot, and may outlive either
(LLP 0007, LLP 0018). Stim never stops it. The local cache is emptied whole
at critical pressure (rung 3), only when no Stim run holds its claim and no
sccache process can be found. An unrelated sccache server can therefore
defer cleanup too. Cache accounting does not include a caller's custom
storage.

## Links

- Issues: #5512, #5516, #5523, #5528, #5530, #5979, #6012, #6016, #6024, #6025. Pull requests: #5518, #5519,
  #5527, #5539. Locking follow-up: #5542.
- Code: `packages/stim-cli/src/workspace/cargo-target.ts`,
  `packages/stim-cli/src/workspace/cargo-lock.ts`,
  `packages/stim-cli/src/daemon/dormant-outputs.ts`,
  `packages/stim-cli/src/disk-reserve.ts`,
  `packages/stim-cli/src/stimd/passes/cargo-target.ts`,
  `packages/stim-cli/src/stimd/passes/defer.ts`,
  `packages/stim-cli/src/daemon/ladder.ts` (`cargoTargetsStep`),
  `packages/core/state/settings-registry.ts` (`maintenance.cargoTargetMaxGb`).
