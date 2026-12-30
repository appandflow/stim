# LLP 0001: Disk pressure levels and what each deletes

**Type:** Decision
**Status:** Active
**Systems:** Cleanup
**Author:** Janic Duplessis / Claude
**Date:** 2026-11-12
**Related:** LLP 0002, LLP 0003, LLP 0005

## Stim gc deletes by default

`stim gc` runs one automatic maintenance pass at the pressure level the machine
measures, and deletes. `--dry-run` reports and deletes nothing; `--pressure
<normal|high|critical>` replaces the measured level. There are no selectors for
what to delete: the level decides. The daemon and `stim gc` run the same passes.

Reason: one model of cleanup instead of two that drift apart, and a single
command that frees everything Stim can safely free when a disk is full.

Maintainer decision: "Lets redesign stim gc command by default with no args it
should do same as a maintenance run, add --dry-run flag for no deletion and
allow overriding pressure, lets remove the super convulted option that allows
specifying what to delete it should all be automatic based on pressure level",
2026-11-11.

Maintainer decision: "no need for replacement we will release 2.0 I tihnk so
can be breaking", 2026-11-11. The removed flags (`--delete`, `--cache`,
`--older-than`, `--worktrees`) are unknown options with no replacement hint.

A dry run answers from the cached gc report in
`$STIM_HOME/gc/report-cache.json`, the one Stim Desktop and phone machine
details read (LLP 0012, "The gc report answers from its cache"), and prints
when it was measured; `--json` adds `measured` with the report's time and each
part's (plan, sections, inventory). A report older than an hour still answers
and says so on stderr, with the `--refresh` command. With no cached report,
with `--refresh`, or when the machine measures another pressure level than the
one the report was read at, the dry run sweeps the same report in its own
process, prints it and caches it. Like the report stimd writes, that sweep
reads build-state sizes only from the disk-usage cache and walks no unknown
dependency size. `--pressure` scans in its own process and
leaves the cache as it is, since the cached plan holds only the measured
level. `--refresh` without `--dry-run` is refused: an acting `stim gc`, a
maintenance pass and Stim Desktop's Free space never read the cached report
and read each candidate again before they delete.

Maintainer decision: "could gc defaults to cached, but have refresh flag or smt", 2026-11-27, quoted on [#6606](https://github.com/appandflow/stim/issues/6606).

Maintainer decision: "same way automatic maintenance and desktop will work?", 2026-11-27, quoted on [#6606](https://github.com/appandflow/stim/issues/6606).

Chosen by the implementing agent, not the maintainer: the `measured` field,
answering from a cached report of any age with a note past an hour, sweeping
again when the measured level changed, the sweep's report-mode reads,
`--pressure` scanning in process, and refusing `--refresh` without
`--dry-run`.

At normal pressure, while `daemon.mode` is on, a dry run also previews the
idle stage the next stimd tick runs, which no acting `stim gc` at normal runs: the idle pass's own dry run
(`act: false`, no memory or disk pressure input) lists each workspace idle past
`idle.minutes` as a `kept` `idle-stage` row with rung null, reason `no activity
for idle.minutes`, and its threshold and last activity in the detail. Without
disk pressure the idle stop keeps build outputs (The idle stop keeps build
outputs), so the rows free no bytes and say the outputs stay. The rows are `kept`
because `stim gc` itself does not take them: they count
toward no dry-run total or `actionable`, and the plain summary lists them as
the next daemon tick's. A workspace whose idle check failed, or whose
simulators could not be listed, is a `failed` row instead. Like the acting tick,
the dry run counts a person using a focused Simulator or emulator window and a
device booted again after an idle shutdown as activity, but writes neither to
the workspace's state (#6725). Like every row of the cached report, the preview is as old as the
report, so it misses a workspace that went idle after it was measured;
`--refresh` reads it now. Above normal the forced ladder already
lists the idle stage as rung 1, so the preview runs only at normal. It reports
whatever the idle pass decides, so a change to what that stage stops or deletes
reaches the preview without a second planner (#6722).

Chosen by the implementing agent, not the maintainer: previewing only in the
dry run (an acting `stim gc` at normal still leaves the idle stage to stimd),
the row's outcome, rung, reason and detail, and showing the rows only while
`daemon.mode` is on, since under `report` or `off` no tick stops anything.

## A gc pass does not depend on the directory it runs from

`stim gc` (acting and dry run), the passes stimd runs and the shared gc report
plan the same work whichever directory they start from. No pass keeps a
workspace because the command that started it runs there; the guards that keep
a workspace in use stay (running dev servers and devices, live claims, the
agent sessions and Stim commands that keep a worktree from removal, idle and dormant periods,
recent use, pins, the pnpm patch copy-aside, and every fail-closed rule). An
acting pass's child processes run from stimd's directory, so a pass that
removes the worktree a `stim gc` ran from goes on normally. The orphaned EAS
session stop, which listed only the current Expo project's sessions through
eas-cli, is no longer part of gc: listing every project's would take a
per-project network scan. Only `--pressure` and the other explicit flags
change the plan. The command ladder that start, ios and android run before a
build still keeps the workspace it builds.

Asked after the coordinator explained that `stim gc` keeps the workspace it
runs from, and that this is what makes a shared cache disagree with each
caller's preview:

Maintainer decision: "lets just drop this rule", 2026-11-29, quoted on [#6612](https://github.com/appandflow/stim/issues/6612#issuecomment-7250891950).

Maintainer decision: "can we make it so gc doesnt depend on workspace", 2026-11-29, quoted on [#6612](https://github.com/appandflow/stim/issues/6612#issuecomment-7250891950).

Dropping the EAS session stop rather than scanning every Expo project is the
implementing agent's choice.

## stimd keeps the gc report fresh

The gc marks (below, "The lane marks what each checkout could free") and the
cached gc report are the one set of gc caches. stimd keeps both fresh, and
every reader (`stim gc --dry-run`, stim-server for Desktop and phone details)
only reads them and shows their age. The report is the dry-run payload with
when its sweep and each part started. Its plan runs in report mode, so the
dormant reduction's checkout output rows come from the saved marks and
disk-usage sizes and walk no unknown dependency size; the plan's size
measurement of Stim's workspace outputs and caches, the storage sections and
the device inventory read their own sources, the machine-wide ones
(simulators, caches, temporary leftovers) included.

The refresh is part of the passes thread's mark refresh request, under its
lifetime: it runs only at normal pressure with `daemon.mode` on, a tick that
measures high or critical pressure, `off` and a pending restart or engine
switch cancel it, and shutdown waits for it. After a refresh that tried
every known root, stimd sweeps the report when the cached one is 15 minutes
old and a mark was written after it, an hour old, or read at a level other
than normal, and not within 15 minutes of a failed sweep or while a timed-out
read of the passes thread is pending; the sweep runs as a report with a 15
minute budget, so a child's cleanup failure reaches stimd's cleanup check. It writes the file unless it
already holds a report measured later. Under `off` or `report`, at high or
critical pressure, or with no stimd, the report ages; readers show its age and
the `--refresh` command, and a dry run at another level sweeps again. An
acting pass does not refresh it (#6624). stim-server sweeps in process only when
the report is missing or Desktop asks for fresh, and writes the same file.
Nothing deletes from the report: each deleting path reads its candidates
again first.

Maintainer decision: "Ideally we really need everything to use the same caches, and unless only server needs it stimd should keep it fresh", 2026-11-29, quoted on [#6612](https://github.com/appandflow/stim/issues/6612#issuecomment-7249309926).

Asked "Should I rework #6623 and #6625 that way, with the report built from stimd's gc marks and no new stimd job, before the release?", the maintainer answered:

Maintainer decision: "Yes", 2026-11-29, quoted on [#6612](https://github.com/appandflow/stim/issues/6612#issuecomment-7249309926).

Chosen by the implementing agent, not the maintainer: the 15 minute and one
hour refresh bounds, which follow the marks' 10 minute and hourly tiers
without sweeping more often than a large machine's minutes-long sweep allows;
sweeping only after a complete mark refresh; and keeping the storage sections'
worktree rows on their own git reads, since a mark holds no pull request,
merge target or idle days.

## Levels and defaults

Maintainer decision: "For 2. It should omly look at the disk where stim builds folder is",
2026-12-27, quoted on [#7692](https://github.com/appandflow/stim/issues/7692#issuecomment-8136616770).

Only volumes holding the Stim home, storage directory, build worker root or
Metro cache set disk pressure. Registering a checkout adds no volume. The
hard floor separately checks the workspace and Stim home volumes on each run.

| Level    | Free disk under                       | Setting               | Default                                      |
| -------- | ------------------------------------- | --------------------- | -------------------------------------------- |
| high     | the high level                        | `disk.minFreeGb`      | 10% of volume total, clamped to 40 to 100 GB |
| critical | the critical level, or the hard floor | `disk.criticalFreeGb` | 3% of volume total, clamped to 15 to 30 GB   |
| refuse   | the hard floor on recheck             | `disk.hardFloorGb`    | 5 GB                                         |

Unset thresholds scale per volume (`256 GB -> 40 GB / 15 GB`, `512 GB -> 51 GB / 15 GB`,
`1 TB -> 100 GB / 30 GB`, `2 TB+ -> 100 GB / 30 GB`); an explicit number overrides scaling for
every volume. A zero disables that threshold. Critical pressure still applies below the hard floor. When a volume's total size is unavailable, the
minimum clamp (`40 GB` high, `15 GB` critical) applies.

Maintainer decision: "Also I wonder if our default disk tresholds should be based on disk size",
2026-12-18, quoted on [#7508](https://github.com/appandflow/stim/issues/7508#issuecomment-7850351873).

Maintainer decision: "maybe with a min / max", 2026-12-18, quoted on
[#7508](https://github.com/appandflow/stim/issues/7508#issuecomment-7850351873).

Maintainer decision: "Lets focus on these stim issues, implement it, release and see if it
improves our space to our ~200gb target", 2026-12-18, quoted on
[#7508](https://github.com/appandflow/stim/issues/7508#issuecomment-7850351873).

Maintainer decision: "Should we rework the default? It does look a bit big", 2026-12-24, quoted on [#7654](https://github.com/appandflow/stim/issues/7654).

Maintainer decision: "Can u think of a better default tweak the nimbers", 2026-12-24, quoted on [#7654](https://github.com/appandflow/stim/issues/7654).

The coordinator chose 10% bounded by 40 and 100 GB and 3% bounded by 15 and
30 GB to avoid repeated cleanup on large volumes with ample free space.

Of these levels, only the hard floor refuses a command (`start`, `ios` and
`android` with `STIM_LOW_DISK`). High and critical only reclaim. The separate
build headroom check can refuse a local native compile (LLP 0006).

The refusal's `Largest uses` list ranks measured paths by size only on volumes
still below the hard floor. It checks the known Stim state, cache and device
paths and up to 12 project paths. The current checkout gets the first project
slot if it is on a short volume. Remaining slots come from the registry,
including linked worktrees. Each size walk stays on its starting filesystem
and has a 10-second timeout. A registered path on an unresponsive mount can
delay the refusal. Nested project sizes can overlap. The list is diagnostic,
not a deletion plan, and is omitted when no qualifying path has a measured
size (#7117).

Reason: a cold Xcode build can take a disk from 15 GB to 7.3 GB free in three
minutes, so a critical level of a few GB is reached only after the disk is
nearly full. The high level stays above critical so high always acts first.

Maintainer decision: "Ok I think 6gb is way too small for default considering
some projects can take several gbs (I guess headroom check will help, but maybe
raise to 20gb)", 2026-11-11, for `disk.criticalFreeGb`.

Maintainer decision: "40gb for high sounds good too", 2026-11-11, for
`disk.minFreeGb`. The 40 GB figure was proposed by the coordinator.

## Storage shows the limits for the displayed volume

Desktop marks high and critical pressure on the Storage bar using the
limits stimd reports for that volume in `daemon.diskPacer`. The fill and
the marks share one scale so the fill crosses each mark at the reported
limit. Defaults scale per volume. The critical mark stays at the hard floor
when `disk.criticalFreeGb` is zero and disappears only when both are zero.
Desktop leaves out a mark when the limit is absent or the volume cannot be matched.

Maintainer decision: "Also can we show a little bar where tresholds are",
2026-12-25, quoted on [#7681](https://github.com/appandflow/stim/issues/7681).

## Predictive disk cleanup

The daemon keeps five minutes of free-space readings per device in memory,
coalesced by minute; sample gaps beyond six minutes, backward clock steps, or a
detected sleep reset the rate window so pre-sleep readings do not skew post-wake
rates (#7646). A filling volume still measured normal can request high
cleanup on that device toward `disk.minFreeGb + fill rate × lead time`. Lead
time is the last sweep's first measured positive free-space delta plus the
actual next tick interval (one minute active, five minutes quiet); before a
successful observation it is one tick. Flat or recovering volumes start none.
At least 60 seconds of elapsed samples are required; a wall-clock minute
boundary alone supplies no admission evidence. Forecasts expire after five
minutes, checked on grant and between resumed candidates. Predictive Cargo
retry clocks are per device and independent of measured-pressure clocks.
Measured pressure stays normal. Real pressure stops predictive work, then the
ordinary scheduler acquires the appropriate turn immediately. Prediction never
runs rung 4 (the dormant stage, which deletes owned devices) or rung 9, changes
build refusals, or replaces manual pressure policy, and its rung 1 leaves a
whole Cargo `target/` to rung 3's trims. A transient write would otherwise cost
a device's local data or a cold Cargo rebuild while the volume still has room;
measured pressure on the volume or a forced `stim gc --pressure` still takes
both.

Learning currently uses completed saved-output removals and Cargo pressure
trims. It pairs adjacent same-device free-space probes before a candidate
handoff, after its claims, child and locks settle. The first positive delta per
device/pass includes queue wait and probe time, bounded to the five-minute
prediction window; observations that span a detected sleep, take more than five minutes from
sweep start to the first positive delta, or see a backward clock step do not
train it (#7646). Unknown devices, failed
or kept actions, pending trash estimates and another owner's later free space do
not train it. Uninstrumented cleanup can make the learned lead conservative.
Rates and timing disappear when the daemon exits or a volume disappears.

Status reports each volume's fill rate. Doctor reports an hour-long predictive
episode only after admitted cleanup and fresh measurements still below its
target; clearing the target or ending prediction resets that evidence. This
adds no timeout, refusal or setting.

## What each level deletes

Each level includes the ones below it. Cleanup follows a two-bucket rule (#7508):

1. **Age-trackable regenerable artifacts** tighten their staleness age threshold smoothly with disk
   pressure (`normal -> high -> critical`) while keeping all hard safety guards (in-use processes,
   active sessions, active Xcode SDK, pins, locks, uncommitted/unpushed user source files):
   - Build outputs (`target/`, SwiftPM `.build/`, Gradle `build/`, `.cxx`, `.next`, DerivedData),
     including idle non-in-use linked worktrees held for unpushed/unmerged commits: `normal: 3d`,
     `high: 2h`, `critical: 2m` (0m target with a 2-minute active-write safety floor).
   - Linked worktree `node_modules` and `Pods` (including un-warmed discovered linked worktrees):
     `normal: idle.dormantDays` (restorable only), `high: min(2d, idle.dormantDays)` (rung 10,
     above `disk.criticalDependencyMinGb`), `critical: 2m`.
   - Source (main) checkout `node_modules` and `Pods`: `normal: idle.sourceDormantDays`,
     `high: min(5d, idle.sourceDormantDays)` (rung 10), `critical: min(1d, idle.sourceDormantDays)`.
   - Unused iOS Simulator runtimes and unused Android system images (0 devices/AVDs attached,
     keeping active Xcode SDK): `normal: max(olderThanDays, 14d)`, `high: 3d`, `critical: 1d`.
2. **Global shared / external caches** (non-age-trackable or cap-based) use pressure-based cap/LRU
   trimming and rung 9 cleaning at both `high` (stopping once the high target clears) and
   `critical`.

No rung removes a whole worktree.

Maintainer decision: "Can we try moving more things to high pressure instead of waiting for
critical", 2026-12-18, quoted on [#7508](https://github.com/appandflow/stim/issues/7508#issuecomment-7850351873).

Maintainer decision: "I wonder if we should simplify some rules where disk pressure just changes
how recently used things that are going to be deleted can be. So if we take old runtimes for
example, lets say at normal pressure we delete after 14 days, high 3, and critical 1", 2026-12-18,
quoted on [#7508](https://github.com/appandflow/stim/issues/7508#issuecomment-7850351873).

Maintainer decision: "Basically stuff that we cant track age, or age doesnt make sense can stay
pressure based only", 2026-12-18, quoted on
[#7508](https://github.com/appandflow/stim/issues/7508#issuecomment-7850351873).

Maintainer decision: "But generally everything stim tracks should be subject to deletion",
2026-12-18, quoted on [#7508](https://github.com/appandflow/stim/issues/7508#issuecomment-7850351873).

Earlier history:

- normal: the automatic maintenance plan (caps, the age sweep, orphans, stale
  records, finished linked worktrees after `gc.worktreeGraceMinutes`, unused
  simulator runtimes and Android system images), and every workspace idle `idle.dormantDays`
  reduced to its minimal size.
- high: the pressure ladder, rungs 0 to 6, 9 and 10 (with pressure-scaled staleness ages); every
  Cargo `target/` on the volume loses its stale profiles and `incremental/` data (LLP 0005), idle
  registered workspace and linked worktree build outputs go after 2 hours, unused toolchains and external caches/system
  images run in rung 9 while short, and large stale dependency trees go in rung 10.
- critical: shorter staleness ages, device recordings and archives (rung 8), and full rung 9/10
  reclamation.

Maintainer decision: "make sure all things we can delete are actually deleted
at max pressure level", 2026-11-11. #6025 and #6962 narrowed it, #7189 restored
critical dependencies, and #7508 generalizes reclamation across high and critical via
pressure-scaled staleness ages.

## The user's temp folders are disposable

The daily age sweep and rung 6 delete the user's own top-level entries in
`$TMPDIR` and `/tmp` (`/private/tmp` on macOS) whose whole tree, by mtime and
ctime, is untouched for `maintenance.olderThanDays` (3), and for one day at
critical. An entry stays when a running process has something in it open or
uses it as its working directory (one `lsof`, or one `/proc` read on Linux,
taken again just before the deletions start), when it holds a socket or pipe,
is on or crosses onto another filesystem than its root, or cannot be read,
when it holds or sits inside a folder Stim manages, and when any git checkout
in its tree has uncommitted changes or unpushed work. For a repository, whose
`.git` goes with the entry, unpushed work is a commit on any ref but a tag
(HEAD, a branch, the stash) that no remote-tracking ref contains; a linked
worktree gets the worktree sweep's check. An entry with more than 50
checkouts is kept whole. Symlinks, other users' entries,
`com.apple.*`, `TemporaryItems`, lock and pid files, and what other rules
manage there (TMPDIR leftovers, Metro file maps, Jest's cache) are never
listed. A scoped Stim home and Windows skip it.

Reason: macOS removes old temp items only at a restart, so a Mac that is
rarely restarted keeps everything tools and agents leave there. On 2026-12-17
a Mac held about 20 GB of such entries untouched for three days, beside the
208 KB Stim's named TMPDIR leftovers covered (#7437, #7466). The whole tree's
newest time keeps a folder in use whole; a container such as an agent's
scratchpad root, written by some session every minute, is never taken.

Maintainer decision: "Start work on all those, as well as any bugs that
causes disk space that should be reclaimable", 2026-12-17, quoted on
[#7466](https://github.com/appandflow/stim/issues/7466#issuecomment-7822050504).

The maintainer asked about #7437's temp folders, quoted on the same comment:
"what is the plan to handle these? Should we just wathc the tmp folder by
default? Assuming what is there is disposable", 2026-12-17.

Chosen by the coordinator in answer, not yet approved by the maintainer: the
rule above, its three days through `maintenance.olderThanDays` and one day at
critical with no new setting, and the git checkout guard.

## A cleanup that freed nothing rests for a day

A tool cache (rung 9) whose clean failed or freed nothing, and a temp folder
entry (rung 6) a delete failed on, are left alone for 24 hours by the
stim-daemon's pressure passes. A tool cache that has grown by 256 MB since, or a
temp folder entry whose own times changed, is tried again before that. A tool
cache that is already empty runs no command. The record is
`$STIM_HOME/gc/cleanup-rests.json`, since the stim-daemon replaces the thread
its passes run in.

A cleanup someone asked for ignores the record: `stim gc`, a pressure pass a
gc request has joined, a pass for a command that waits at the hard floor, and
any pass that measures a volume below `disk.hardFloorGb`.

Reason: on 2026-12-24 a Mac under pressure all day ran the same cleaners every
hour for nothing: `pnpm store prune` failed after 60 to 150 seconds each time,
Homebrew's cleanup freed nothing of 43 MB, the Yarn and CocoaPods caches were
already empty, and each pass failed again on the same 21 temp folder entries,
which macOS does not let their owner delete.

Chosen by the coordinator and the implementer of #7636, not yet approved by
the maintainer: the 24 hours, the 256 MB, and which passes ignore the record.

## The ladder runs by yield

The ladder runs its rungs in this order: rung 0 (memory), rung 2 (parked
devices), rung 3 (Stim's shared caches, then the Cargo trims), rung 1 (the
build outputs of stopped workspaces), then rungs 4, 6, 8, 9 and 10. The rung
numbers name the steps and do not change. Rungs 5 and 7 are retired and not
reused. Each rung measures again before it starts and the ladder
stops once no volume is under pressure. When that measurement finds the disk
critical after a rung ran below critical, the pass starts again once from its
first rung, so rungs 2, 3 and 1 run at critical before rungs 4 to 10. A rung
that runs at high measures between its steps too: when it finds the disk
critical it stops there and the pass starts again, also after its last rung.

Rung 3 runs its Cargo trims even when its shared caches failed (a lock that did
not answer, a full disk), recording that failure as a failed action. It trims
the targets largest first, by the size the disk-usage cache records for each.
The size scan measures every registered target but only six discovered ones
per pass, and writes each size into the disk-usage cache, so a size survives
the later scans that measure other targets; the caps still plan from the scan's
own list. A target with no recorded size, or none newer than this process's
last attempt to trim it, follows in plan order, so a target the ladder tried
does not stay first. Before each trim the daemon's ladder measures that target's
volume again and skips the target once its volume is no longer short, since a
larger target's trim may have cleared it; a build's headroom run keeps its own
free-space target.

At measured disk pressure, rung 1 uses the same idle age for stopped registered
workspaces and linked worktrees, 2 hours at high and 2 minutes at critical
(#7653). Explicit `--pressure high` keeps the 2-minute age except for a linked
worktree's marked root Cargo target and Swift package builds under
`apps/*/.build`, which keep the 2-hour age (#7335, #7508). The
sweep takes the workspace locks and checks activity and pins across the checkout,
including registered nested apps. The grace period still gates removal of the
worktree itself. A registered workspace whose only output is its `target/` stays
a candidate, so `stim gc --dry-run` lists what the acting pass deletes.

Reason: on 2026-11-19 a pass at high spent 327 s and then 132 s in rung 1's
evidence reads of 174 checkouts and took nothing. Rung 3 then spent 622 of its
727 s on three Cargo targets that freed nothing; about 47 GB of its 51.5 GB came
from three targets it reached in its last 86 s. Over 2026-11-16 to 2026-11-20
rungs 2 and 3 freed 3.8 and 245.9 GiB at 22.6 and 3.8 GiB per minute, and rung
1 freed 31 GiB at 0.25.

Maintainer decision: "I agree lets do this and ur recommendations from prev
messages, also lets do the changes now that u flagged as after 2.0 id rather
delay than ship what we have", 2026-11-20, on #6025, whose decided list
includes this order and leaving target-only checkouts out of rung 1.

Chosen by the implementer of #6025, not the maintainer: the rung numbers stay,
rung 4 stays after rung 1 because it needs the same evidence reads, an unsized
or already tried target goes after the sized ones, and the sizes persist in the
disk-usage cache rather than in the scan's list, so stale sizes never drive a
cap trim. The per-target volume check, the Cargo step's isolation from cache
failures and the persisted sizes followed the first review of #6029.

Chosen by the implementer of #7393, not the maintainer: the restart on a rise
to critical, at most once per pass. On 2026-12-16 the disk reached critical
after rung 1 of a pass that started at high; rungs 9 and 10 then ran for 528 s
and freed nothing, and the disk filled before the next pass trimmed about 12 GB of
Cargo data at critical.

Chosen by the implementer of #7636, not the maintainer: the same restart from
within a rung. On 2026-12-24 one pass ran rung 1 at high for 10 minutes and
started again at critical only once that rung ended. Rung 9 still finishes
first: its hourly clocks move when it starts, so a pass that left it halfway
would skip the rest for an hour.

A summary table lives in `website/docs/maintenance.md` and the full one in
`stim guide cleanup`; this document records why the levels are shaped this
way, not the table.

## Pressure acts without waiting for measurement or load

While any volume is at high or critical, no cleanup step waits for a size
scan, a `du` of what it frees, or host load to drop. A step whose decision
needs no byte count (the Cargo `target/` trim, LLP 0005) plans from structure
and runs in the same ladder pass, after the shared caches of rung 3 (The ladder
runs by yield); a step that needs sizes measures them at once. The shared
caches at high are measured with one walk each, bounded at 120 s, and trimmed
to half their cap; each directory entry evicted is sized with a bounded walk
that does not block the event loop. A cache whose walk fails is kept with a
kept action. At critical rung 3 empties caches, including the fingerprint
index and memo, without a size walk. Each action reports only the positive
change in free space on its own volume before and after deletion. It reports
0 if either read fails or free space does not rise. Space freed on a separate
filesystem is not counted. Concurrent writes or deletes on the measured volume
or another volume sharing its free space can skew the estimate.
A recorded size is not used to choose what to trim at high: a `stim gc`
running beside the daemon would evict against the same number. Host load
defers the size, idle, worktree and sweep checks only while every volume is at
normal, and each for at most 3 hours. The walk itself keeps its protections (one at a time, the walk claim,
time limits, abort on handover). Walks above normal run at normal priority:
under the load that defers a walk at normal, a walk niced to 19 gets almost no
CPU, and the disk is what is short.

Reason: on 2026-11-14 a Mac spent an evening at high and critical, reached 0.2
GB free three times, and emptied Stim's own shared caches before it trimmed 40
GB of Cargo data it was allowed to remove. The Cargo trim was planned only by
the maintenance pass, which starts after the daemon tick's pressure ladder
(112 minutes that evening) and after the lane's dormant dependency step (69
minutes), so it waited 3 h 26 min from the previous Cargo measurement. Since
#6025 the shared caches again go before the Cargo trim, but within one pass:
Stim's caches free their bytes in seconds, and the trim follows in the same
pass instead of hours later.

Maintainer decision: "we def should not have to wait on full disk measurement
to be able to remove caches", 2026-11-14.

Maintainer decision: "Lets make sure that if disk space is low we do any needed
measurement right away since disk space is prio over cpu use", 2026-11-14.

Chosen by the coordinator, not the maintainer: the Cargo trim runs as the last
step of ladder rung 3, after the shared caches (The ladder runs by yield), at most every 10 minutes at high in the long-lived daemon (a build command's
ladder runs it once, and leaves its own workspace's `target/` alone), so a
checkout in use does not lose its `incremental/` data every tick; walks above
normal are not niced.

Chosen by the implementer of #7394, not the maintainer: at critical the Cargo
trim runs on every pass, with no 10-minute wait. On 2026-12-16 free space fell
from 38.4 GB to 18.5 GB within 10 minutes of a trim at high while the wait held
the next one. The wait stays at high, where a rebuild of a checkout in use
rewrites its `incremental/` data with no net fill, so a waiver keyed on lost
free space would trim that checkout on nearly every pass; the next paragraph
keys the waiver on the free space recorded before the trim instead. A rise to critical
restarts the pass into rung 3 (The ladder runs by yield), so the trim follows
at once.

Chosen by the implementer of #7394, not the maintainer: at high the stim-daemon
records the lowest free space of the short volumes just before each Cargo trim,
and the next pass trims again within the 10 minutes once that free space has
fallen 256 MB below the recorded value, the drop that lets a volume at critical
bypass the ladder's pacing (A ladder pass that frees nothing waits). The
value is taken before the trim, so a checkout that rebuilds the `incremental/`
data the trim removed only brings free space back to it, and that rebuild alone
does not waive the wait. Data absent or partial at the baseline, such as a
target not yet rebuilt since an earlier trim or one mid-build, does count as fill
when it is rebuilt, so with several checkouts building at different times a
checkout in use can lose `incremental/` a few times within the 10 minutes. Each
such trim needs 256 MB more on disk than at the previous baseline, so the repeats
are bounded by the full size of the targets. A baseline taken after the trim re-armed on
every rebuild (#7406 review). A predictive pass keeps the wait. The value lives
with the stim-daemon's clocks; with none recorded, the wait holds.

## A ladder pass that frees nothing waits

A pass frees something when one of its actions removed something it counted in
bytes. An action that freed no bytes, such as a Gradle stop, a parked simulator
shut down for memory, or a Cargo trim whose volume gained nothing because other
writers filled it meanwhile, does not count, and it does not drop the git reads
the rungs share. A cache emptied at critical counts only when its volume
reports a gain in free space. An action that failed after removing part of its
target counts the bytes it freed: a critical cache empty that removed some
entries records its volume's gain on the failed action, marked partial, and
`stim gc` adds those bytes to the total it removed (#7210).

After a daemon ladder pass that freed nothing, the next pass waits four times
that pass's duration, at most 15 minutes, or at most one minute at critical. A
rise of the disk or the memory level, any measured volume that is new or reached
a higher level since that pass, a volume at critical that lost 256 MB, any other
volume that lost 2 GB, or a command that asks the daemon for a tick (the hard
floor) runs it at once. A pass that starts and ends with the disk at high and
memory at normal, and removed under 100 MB, counts as one that freed nothing.
The idle and dormant stages still run on every tick; a ladder pass runs inside
the tick, so a long pass delays the next tick. A build's headroom ladder and
`stim gc` are not paced.
In a quiet home where pressure is the only thing holding stimd, a pass that
freed nothing also moves the tick to the 5-minute cadence (LLP 0021, A detached
stimd stays up 15 idle minutes and under disk pressure).

Reason: on a Linux worker held at critical by space Stim cannot free, 615 of 657
ladder passes in a day freed nothing, and the ladder ran about 53% of the wall
clock with a git spawn per checkout per rung, so stimd used 30 to 40% of a core
for days (#5933). At high, the factor keeps a pass that frees nothing under a
fifth of the time while the full four-times wait applies, that is for passes
under 225 seconds; past that the 15-minute cap holds, so the incident's
335-second pass below would run about 27% of the time at high. The cap bounds
how late a newly idle tree is taken, and the bypasses keep a disk that is
filling, or new memory pressure, from waiting. At critical the one-minute cap
lets the ladder rerun on every tick, so a pass longer than 15 seconds that frees
nothing can take more than a fifth of the time: a 335-second pass followed by a
one-minute wait runs about 85% of the time. A worker held at critical, the #5933
case, is back to that cost; the long wait covers a volume held at high.

On 2026-11-19 a MacBook filled to 121 MB free while native builds grew Cargo
targets past 20 GB (#6011). A ladder pass at high took 335 seconds and freed
nothing, almost all of it in rung 1. At 22:46 UTC stimd paced the next tick;
the tick after it ran the ladder, so pacing delayed the next pass by about one
tick. That pass spent 132 seconds in rung 1, then trimmed Cargo targets in rung
3 from 22:51; a trim failed with ENOSPC at 23:01 UTC, before the two targets
that freed 21.8 GB and 23.3 GB were reached. Most of the delay was pass
duration and trim order, not pacing; those are separate from this rule. The
bypasses still keep a filling disk from waiting a full pace: on a volume at
critical, a 256 MB drop since the last pass lets the next tick bypass the
remaining wait.

On 2026-12-24 a Mac with several active worktrees stayed at high for two hours
and the ladder ran about half of that time (#7650). Of 11 passes that freed
nothing or about 1 KB, 9 were followed by the next one after about a minute:
builds had used 256 MB, or the bytes counted as progress. At critical the 256 MB
stays, and a disk that falls from high to critical ends the wait whatever it
lost.

Chosen by the implementer of #6011, not the maintainer: critical keeps the wait
of four times the pass, capped at one minute, the daemon's tick. A build, boot
or test slot request or release asks stimd for a tick at once, and with no wait
a pass that freed nothing at critical would start again as soon as it ended.

Chosen by the implementers, not the maintainer: the 256 MB drop for a volume at
critical (#6011), and the 2 GB drop for any other volume and the 100 MB (#7650).
Until #7650 a volume at high needed 256 MB and one at normal 1 GB.

Pacing on bytes is part of #6025's decision. On 2026-11-19, on a build with
pacing, passes whose only actions freed 0 bytes or 2 KB let the next pass start
at once, three times in under an hour. Chosen by the implementer of #6025, not
the maintainer: any byte counts (since #7650 100 MB for a disk at high), and a
pass under memory pressure alone that only stopped processes is paced too; its
rungs take seconds, so its wait is about a tick, and a memory level that rises
still runs the ladder at once.

Maintainer decision: "Good for both points", 2026-11-18, in answer to whether
a wait of up to 15 minutes after a pass that freed nothing is acceptable, given
that disk space comes before CPU use (#5933, pull request #5939).

Maintainer decision: "lets do both", 2026-11-20, in answer to whether to keep
both the critical-pressure bypass and the falling-free-space bypass of the
ladder's pacing wait
([#6011 comment](https://github.com/appandflow/stim/issues/6011#issuecomment-7031008184)).

## A pass logs its measured free disk

Each ladder pass, the daemon's disk pass and a command's own ladder, writes one
info `pressure_pass` record to `daemon.ndjson` when it ends: per volume the free
bytes of the first and the last reading the ladder took, their difference
`freeDeltaBytes`, and `bytes`, the summed size its actions removed. It takes no
reading of its own. An acting `stim gc` reads free disk when it starts and ends
and prints the change beside the size it removed (`freeDisk` in `--json`).
Totals of `bytes` shown to a person say "removed", not "freed".

`bytes` stays the size of what an action deleted: APFS clones count in full,
and build outputs agents rebuild between passes count again on every pass. The
measured change counts every writer on the volume during the pass, so it can be
negative and is never split across actions. Actions get no per-action
measurement: with agents building in parallel, a delta around one action is
mostly other writers.

Reason: on 2026-12-17 the daemon recorded 383 GB of `delete-build-outputs` and
97 GB of `trim-cargo` in one day on a 1 TB disk, and the logs could not say when
free space rose or by how much (#7480).

Chosen by the implementer of #7480, not the maintainer: one record per pass
rather than per rung, no per-action delta, and no count of build outputs
deleted again within hours, which needs a per-target record of past deletions
that Stim does not keep.

## Only critical takes linked worktree dependencies

Update (#7508): Rung 10 now runs at both **high** and **critical** disk pressure using
pressure-scaled staleness ages (heading kept for `@ref` link stability):

- Linked worktree `node_modules` and `ios/Pods` (including un-warmed discovered linked worktrees):
  `min(2 days, idle.dormantDays)` at `high`, `min(2 minutes, idle.dormantDays)` at `critical`.
- Source (main) checkout `node_modules` and `ios/Pods` (last tier, only when linked trees do not
  clear the level): `min(5 days, idle.sourceDormantDays)` at `high`,
  `min(1 day, idle.sourceDormantDays)` at `critical`.
- At `high`, rung 10 stops as soon as the volume clears the `high` free-space target; at `critical`,
  it stops once `critical` clears. All hard guards remain unchanged (`idle.dormantDays: 0` disables
  rung 10, `idle.sourceDormantDays: 0` disables the main checkout tier, `disk.criticalDependencyMinGb`
  minimum private size, safe dependency mark, in-use/lock/pin/warm-copy/clone-group checks).

Historical context (#7189, #7222, #7458):
Rung 10 originally ran at critical only, taking `node_modules` and `ios/Pods` in linked worktrees
dormant for `idle.dormantDays` first, then those idle for `PRESSURE_IDLE_MS` (2 minutes), largest
private size first in each tier. When `idle.dormantDays` is 0 (the dormant stage is disabled), rung
10 returns early and deletes no dependencies at all. It requires a current dependency mark with no
keep reason and rechecks worktree identity, idle evidence at the tier's threshold, in-use
protections and regenerability. Both the Git worktree root and every registered workspace inside it
must be idle by the full evidence, including when warm recorded the root but only a nested app is
registered. Merely reading files in an editor is not activity. No rung removes a whole worktree, and
the ordinary dormant and worktree removal rules stay unchanged, including `idle.sourceDormantDays`
for the main checkout. Rung 8 still holds only device recordings and archived history.

The rung runs last to avoid reinstalling dependencies if earlier cleanup is
enough. It checks each candidate's volume again and stops when no volume is
critical. An explicit `stim gc --pressure critical` still treats every volume
as short. Acting `gc` records the positive free-space change on the tree's own
volume, or zero if it did not rise or could not be measured. `gc --dry-run`
counts only measured private bytes, never the tree's allocated size, and lists
a tree that the ordinary dormant step would take only once.
`stim gc --dry-run --pressure critical` can use a different minimum from the
daemon, whose value governs acting runs it executes.

Chosen by the implementer of #7189: new rung 10 and
`disk.criticalDependencyMinGb` defaulting to 1 GiB per tree, about 5% of the
default critical free-space floor. Freeing less space is not worth an extra
reinstall for emergency cleanup. The rung uses the existing disk-usage
cache's fresh private bytes measured by `real-size`, largest first. It
checks freshness by install signature, age and clone group again before
deletion, without walking the tree. It skips trees with unknown private size
and trees at or below the minimum. Clones of a protected main checkout stay unless they have enough
private bytes of their own. The per-volume gain is an estimate because other
writers can change free space while the deletion runs. Invalid minimums
are logged and use the default.

Reason: over 2026-11-16 to 2026-11-20 on the maintainer's MacBook, rung 5, rung
7 and the dependency step of rung 8 took 30,179 s, 71% of all rung time, and
freed 1.3 GiB, 0.4% of the bytes. Rung 5 ran 758 actions and kept every one;
79% of its time was its evidence loop over every checkout. #6025 made them
report only and #6063 kept them only in `stim gc`, where their rows still cost
that walk on each run and described space the dormant steps and the worktree
check already reclaim.

The maintainer approved removing those earlier rungs on 2026-12-06, as #6962
records. #7189 narrows that rule after an overnight run stayed short with 11
worktrees of one Expo app whose cloned dependencies freed nothing in ordinary
dormant cleanup.

Maintainer decision: "I think we should still delete them at critical if bigger than min size, agrree with rec", 2026-12-08, on [#7189](https://github.com/appandflow/stim/issues/7189), choosing to delete `node_modules` and Pods of dormant linked worktrees above a minimum size at critical only.

Maintainer decision: "yes", 2026-12-09, choosing that critical pressure takes dependencies from idle, not yet dormant, linked worktrees (#7222).

Chosen by the implementer of #7243: the rung does not trust a saved dependency
mark that records a keep reason on a short volume, or is due, because the
daemon's dependency pass runs at most hourly and the worktree may have gone idle
since. In an acting run it first runs a complete dependency inventory of those
worktrees (a due mark whose saved trees include one on a short volume above the
minimum, or a current mark with a keep reason on such a tree), which recomputes
each tree's keep reason from live evidence, and rewrites only the dependency
section of the mark whether or not it was due. A tree counts toward that
refresh, and toward the rung's candidates, only while its cached private size
could still pass the freshness check before deletion (under 6 hours old, or
under a day with a recorded clone group); an older size cannot qualify the tree
until a walk measures it again, so it no longer forces a full inventory on every
acting critical pass (#7262). When none of a mark's saved trees passes that size
and short-volume check, the rung skips the worktree before it authorizes the
mark, which reads git and can only remove trees. A worktree with no mark is not
refreshed, since writing one would also publish output marks, and a dry run
reads saved marks only and writes none. The checks under the deletion claim are
unchanged. Ranking reads one shared process and agent-session scope, checks
each workspace once, and checks the Git worktree root as well as its registered
workspaces.

Chosen by the implementer of #7222, not the maintainer: the rung's planning and
the worktree list it reads before acting take the disk-turn boundary before each
checkout's Git read, so a hard-floor or other higher-ranked request waits for at
most one checkout read instead of a whole inventory. Discovery itself does not
yield yet.

Chosen by the implementer of #6962, not the maintainer: the remaining rungs
keep their numbers, and 5 and 7 are not reused.

When both linked tiers leave a volume critical, rung 10 takes the same trees
of source (main) checkouts, registered or discovered, as its last tier: idle
for the pressure idle threshold and above `disk.criticalDependencyMinGb` by a
private size whose recorded clone-group stamp still matches, one checkout at a
time, the checkout with the largest tree first, while the volume stays
critical. It selects and deletes through the `idle.sourceDormantDays` path
(The main checkout goes last): the full idle evidence of the checkout and of
every workspace in it, a `stim worktree warm` that copied from it within the
threshold or is copying from it now, the same-path link check, and the warm
claim held exclusively during deletion. `idle.sourceDormantDays` 0 turns this
tier off, and `idle.dormantDays` 0 turns off the whole rung.
`maintenance.cleanAutoDiscoveredDependencies` still keeps the trees of
auto-found checkouts (LLP 0004). Its dependency inventory reads only main
checkout trees whose cached private size already exceeds the minimum, after
listing the worktrees and discovered checkouts as the linked tiers do.

Chosen by the coordinator of #7458, not the maintainer, after the maintainer
asked on 2026-12-17: "Also I wonder if we should clean regenerable stuff from
the main checkouts on critital / long idle period like 7+ days". The long idle
part was already in force through `idle.sourceDormantDays`. This tier brings
back the 2026-11-12 decision quoted in The main checkout goes last. #6025 and
#6962 had removed the rungs that took main checkout dependencies because their
evidence walk over every checkout cost much and freed little; this tier reads
only the trees whose cached size already qualifies, and runs last.

## One task runs every gc deletion

The stim-daemon runs its gc deletions in one task, the passes thread, one at a
time: the disk rungs of each ladder pass, the dormant step (the hourly
reduction of workspaces idle `idle.dormantDays`, One idle day reduces a
workspace) and the automatic maintenance pass. They take turns on one queue,
so none ever runs beside another.

- The tick on the main thread keeps measurement, the idle and dormant stages,
  the rungs that relieve memory (rung 0 and the daemon stops of rung 6) and
  boot reclaim. For the disk rungs it asks the passes thread for a disk pass
  and waits for its result, which pacing and the snapshot use as before.
- The dormant step and the maintenance pass run in units: one checkout's
  reads, each size walk or removal of the dormant outputs, the ranking, one dependency deletion, one
  maintenance check, each size walk of the size check, the plan, one plan
  action (each entry, for a cache trim), or one source checkout's trees. Walks that run side by side hand the turn over once and each waits
  until the lane has it back. Between units a waiting disk pass goes
  first, a hard-floor pass ahead of any other, and the lane then continues
  from where it was. A pass the tick asks for at high waits until the lane has
  had the turn for 60 seconds. Every other pass above normal goes at the next
  unit boundary: critical, hard floor, headroom, an item or an acting `stim gc`. Each deletion still checks its candidate again under its
  workspace's claims right before it acts, so a pass in between cannot leave
  it acting on a stale reading.
- A disk pass therefore waits at most one unit, and the tick's high pass at most
  60 seconds and one unit. The tick waits with it, so a disk that turns critical
  in that time is seen when the pass starts. The longest units are one
  size walk of the maintenance pass, bounded at 120 s, one deletion of a
  dormant `target/` or dependency tree, and the maintenance plan.
- The disk pass measures again before each rung, so a level that fell while
  it waited takes only what the new level needs.
- An acting `stim gc` and the API's `collectGarbage` ask the queue for a gc
  pass (Every gc joins a pass under way). Critical ranks ahead of high, and both
  take the turn at the lane's next unit boundary. Normal gc shares the lane's
  rank and does not cause it to yield. Raising or measuring a queued pass
  changes its rank to its level. Headroom takes the high rank and rechecks its
  volume target on grant (LLP 0006); hard floor ranks ahead of critical.
- Each ticket owns its release and pending handoff. Concurrent boundaries of
  one ticket share that handoff; a different ticket has its own. A resumption
  keeps the granted owner ahead of waiting peers at its rank; new and reranked
  tickets queue after equal peers. Releasing an old ticket
  cannot release the current owner. Pass identity, listeners and results stay
  with the ticket while it waits, and are current again when it resumes.
  A cancelled queued request withdraws its own ticket; a cancelled executing
  pass keeps ownership through its current work and observes cancellation
  after regrant. The covering pass recreates the reserve when it still owns
  the turn or the queue is idle, never while another ticket owns the turn.
- Stopped output marks yield between individual saved paths, after each
  workspace claim and removal has settled. Cargo pressure trims yield between
  targets, after their profile locks close. Tick, manual and headroom callers
  pass their own ticket boundary; manual dormant cleanup uses its existing
  boundary outside workspace claims. A resumed candidate checks cancellation,
  current pressure or the build's free-space target, device scope and current
  in-use or pin protection before removal. Explicit forced runs retain their
  selected level; read-only previews do not hand off a disk turn.
  Keeping one saved output updates only its candidate's keep hint. Current
  mark fields and sibling candidates stay intact. Active-workspace stopping
  and finer units inside a whole manual workspace action remain separate from
  these candidate families (#6101); candidate ranking is #6111.
  A resumed saved output needs its current exact registry key or one targeted
  discovery proof. A rewritten registry alias with no current discovery route
  stays kept rather than resolving every registered root again per path.
- Other acting ladder units hand off after a whole parked-device operation,
  shared-cache trim or empty, rung 6 planned action, history action group, or
  tool-cache plan has returned. The next operation checks cancellation and
  current volume eligibility after reacquiring its turn; existing pressure
  checks still decide whether to continue. Critical parked-device cleanup
  retains its all-parked policy, and explicit unmeasured force retains its
  all-volume scope. Atomic-cache claims, native children and their final
  accounting stay within a unit, as do grouped recordings, archives and
  multi-path tool commands. No nested lock or claim is suspended by these
  outer-action boundaries.
  The final tool cleanup hands off before inventory/reporting. Acting tool
  cleanup measures its selected cache after reacquisition for its own credit;
  surveyed ordering and read-only measurement stay unchanged.
- An owned rung 0 pass hands off between parked and deferred simulator
  shutdowns and after the final group. Native shutdown, pool ownership and
  deferred-marker changes settle first. The next helper rechecks current
  parked ownership or the exact deferral and workspace use. A pre-handoff
  stopped/absent native listing cannot clear a deferral: the owned pass keeps
  that marker for a later fresh-inventory tick. Ordinary tick
  maintenance supplies no disk callback; forced selection stays unchanged.
- Rung 4's pressure ladder hands off between whole dormant workspaces and
  before leaving the rung. Acting admission refreshes the exact registration
  and device-volume gate; the existing claimed stage checks idle/activity and
  pins again, using current measured urgency unless explicitly forced. A
  resumed owned action keeps an already-completed dormant record under the
  workspace claim. All devices and logs of one workspace remain under that stage's
  claim. The ordinary activity pass and finer in-claim loops stay separate.
  Read-only passes neither yield nor refresh their captured project selection.
- The maintenance pass runs before the dormant step, which then takes a turn of
  its own. The maintenance pass gives up its turn once it deletes nothing more,
  before its discovery scan and census.
- When the passes thread ends, a disk pass it had not answered fails as
  unverified cleanup, as a job of that thread does: a child it started may
  still run. A disk pass whose cleanup refusal names one child crosses with
  that child, which stimd watches as it does one of the tick's. An abort of
  the passes thread reaches a disk pass as well as the lane's job.
- The ladder's clocks live as long as stimd, like the dormant step's: rung 9's
  hourly limit, each level's 10-minute Cargo trim limit and the free space
  recorded before a Cargo trim at high (`'cargo high free mb'`). A new passes thread does not run them again early.

Reason for the 60 seconds and the order: on 2026-12-24 high passes followed each
other all day, some for 10 minutes. The lane ran one unit between two of them and
the dormant step came first, so the maintenance checks did not run for hours.

Chosen by the coordinator and the implementer of #7636, not yet approved by the
maintainer: the 60 seconds, that only the tick's high pass waits for them, and
maintenance before the dormant step.

The fingerprint precompute deletes nothing and runs beside a disk pass. The
idle stage's output deletion and the dormant stage's device and archive work
stay in the tick, inside flows that also stop dev servers and devices and
hold workspace claims. A build's headroom ladder takes its own high-rank turn there and rechecks the
build device's target before acting (LLP 0006). Workspace and Cargo claims stay. The API's `deleteGarbageItem` sends an explicit item to the same queue,
after pressure passes and before the lane's next unit. Every item has its own
turn and result, even when two requests name the same item; none joins a pass.
It starts stimd under `off` and acts under `report`, as an explicit request.
An item cancellation or report timeout stops that item; it never detaches as a
whole-pass report timeout does. The caller waits for terminal cleanup, and a
cleanup refusal takes precedence over cancellation or timeout. Completed actions
remain applied. Progress is notification delivered over IPC; an announced or
in-flight action may complete before stimd receives a callback cancellation.

An item and the lane take no outer maintenance claim. The disk turn excludes
this daemon's cleanup units. The worker's report tracks its children and pending work
until cleanup settles, and its existing per-object claims remain unchanged.
An older in-process cleanup may therefore overlap removal of a regenerable
cache that has no per-cache claim; that may repeat work or require a rebuild.
The queue serializes this stimd's cleanup, and workspace, Cargo, archive and
atomic-cache ownership protections still apply.

Reason: on 2026-11-19 the lane's dormant step ran for 49 minutes beside both
slow rung 1 passes and rung 3, walking the same 171 checkouts with its own
`ps`, `lsof`, `git` and `du`, in another thread that shares no caches with the
ladder. One owner and one queue keep them apart with no turn shared across
threads.

Maintainer decision: "Like everything gc related should run in same task ro
avoid concurrency problems", 2026-11-20. The units, the hard-floor priority
and keeping the idle and dormant stages in the tick are the coordinator's and
implementer's reading of it on #6029.

## Explicit cache and archive items can return before removal

An explicit `deleteGarbageItem` for a shared cache or archive moves eligible
content into a typed, exclusively claimed entry under `$STIM_HOME/trash` on
the same filesystem. Only selected directory trees move; regular files are
unlinked in place. It returns `pending` with an estimated byte count once
the move has completed. Pending bytes are not reclaimed bytes. Status exposes
their count and estimate in `maintenance.pendingDelete`; Desktop labels them
pending until physical removal.

Cache selection is unchanged: entry-depth, age and directory protections still
apply, the cache root stays, and atomic caches retain their exterior exclusive
claim while entries move. Archives move under the archive lock; a selected
part clears only that part's bytes and expiry. Recovery completes a part's
metadata update if the process ended between its move and that update.

The worker queues a short-lived trash drain after a successful handoff, ahead
of the maintenance lane and behind explicit items, or at pressure-pass
priority when the latest measurement is critical. The drain owns its child
and claim independently of the requester's cancellation. An off-mode daemon
stays up until the admitted drain settles. A later daemon discovers typed
pending entries at startup and queues their drain. Unverified ownership keeps
an entry. Unsupported moves, including Windows and another filesystem, retain
the existing in-place deletion; report-only caches remain untouched. No Cargo
target or automatic pressure sweep uses this handoff.

Doctor reports the oldest verified typed payload queued for more than 24 hours.
It reuses the pending manifest inventory with bounded asynchronous metadata
reads, without walking payloads, changing estimated pending totals or deleting
anything. Diagnostics check regular manifests at most 64 KiB before opening;
these are ordinary atomic typed records, not foreign concurrently rewritten
files. Malformed, foreign, linked and missing evidence supplies no stale claim.
A later deadline retains a previously verified stale payload with partial
coverage. Caller cancellation still propagates. After rendering and recording
its run, the doctor CLI uses the existing pending-read exit path so an unanswered
native read cannot keep the command alive.

This implements the lazy-free part of the cleanup redesign in #6025 and #6089.

## Queue ownership replaces the maintenance claim

The maintenance lane no longer takes `maintenance/run.claims`. Items, GC
passes, headroom and the lane all use the same disk owner. Workspace, Cargo,
archive and cache claims remain; unverified child cleanup still reaches the
worker's existing cleanup watch (LLP 0007).

`maintenance.running` is the active disk turn's start and trigger;
`maintenance.queued` counts the waiting units, including a lane waiting to
regain its turn. The worker publishes changes through the owning daemon's
claim details, so status works before that daemon completes its first tick.
Only a live shared daemon holder supplies queue state. There is no separate
maintenance claim or unresolved maintenance-claim status.

The hard-floor gate asks for the existing requested daemon tick, whose disk
pass has the hard-floor rank. An unavailable daemon runs no inline ladder;
the gate remeasures and retains its existing `STIM_LOW_DISK` refusal when
still below the floor. Off mode skips that cleanup and report mode deletes
nothing, as before. Build headroom uses its own high-rank queue turn and can
refuse on a measured shortfall after the turn (LLP 0006).

This removes the last command-side fallback without adding a cross-build
compatibility claim. Normal installed clients route to the selected engine;
a deliberately run prequeue copy can still clean locally, so that copy must
be updated before sharing a home with the queue owner (RELEASE.md,
Compatibility and breaking changes).

## Every gc joins a pass under way

An acting `stim gc` and the API's `collectGarbage` send one `gc.run` request
to this home's stimd and run nothing in their own process; `gc --dry-run` and
`previewGarbage` stay there, since they only read. The request starts a stimd
whatever `daemon.mode` says, as Metro does; under `off` that stimd serves the
request as a command it runs and exits after it. With no stimd the request
fails with `STIM_DAEMON_UNAVAILABLE`. stimd's config and environment apply to
the pass, not the caller's `STIM_*` overrides, and its child processes run
from stimd's directory, not the caller's (below, "A gc pass does not depend on
the directory it runs from").

- A request with no level, or a level at or below that of the pass running or
  queued on the passes thread, joins it: the running pass first, then the
  lane's acting maintenance pass, which counts as normal, then the queued one.
  The running pass is another gc pass or the tick's acting disk pass, which
  frees only the volumes under pressure. The maintenance pass runs only the
  checks due then. The joined result names the pass's start, trigger and
  level.
- A queued gc pass joins the first pass that starts, or measures its level,
  at or above the queued level before the queued pass takes its turn: the
  lane's maintenance pass, the tick's disk pass or the running gc pass. Its
  requests then wait for that pass and receive its result.
- A request for a higher level raises the queued gc pass to it, or queues one
  when none waits. At most one gc pass waits. A requester that leaves before
  execution withdraws its level too; the queued level and rank come from the
  remaining requesters. An executing pass keeps its level.
- A request that leaves (an interrupted gc, a cancelled call) stops its pass
  only when no other request waits for it; completed actions stay. The API's
  report budget detaches instead: the client tells stimd before it closes its
  socket, and the pass goes on after the caller exits. stimd stays up for a
  gc request until its pass settles, also under `daemon.mode` off, and does
  not switch engines under one.
- A stimd that stops during the pass fails the request with the remedy to run
  it again (LLP 0012, A command does not continue across a stimd restart).

The caller releases the maintenance disk reserve before starting or contacting
stimd and restores it if startup, hello or cancellation fails before the
request is sent. After transmission the executed or covering pass restores
it when that pass settles, including after a caller detaches. A daemon lost
or refusing the request after transmission may leave the reserve absent until
the next pass. The reserve is rebuildable; the protocol has no ownership
acknowledgement solely to cover that narrow gap.

Reason: one queue for every cleanup, so a gc and the daemon never repeat each
other's work on the same disk.

Maintainer decision: "I would like every cleanup to use the same queue,
including stim gc calls.", 2026-11-20 (#6058).

Maintainer decision: "It should avoid duplicate work too like if gc runs while
maintenance is ongoing I dont think we need to run it twice as long as it is
for same pressure lvl (no flag passed or same value as current run)",
2026-11-20 (#6058).

Maintainer decision: "Always join same level" (a forced `--pressure` level
joins a pass at that level), 2026-11-20 (#6058).

Maintainer decision: "Accept, stimd's config wins", 2026-11-20 (#6058).

A lower level joins and a higher level queues one pass: the coordinator's
plan on #6058. That a request leaving stops only a pass it alone waits for is
the implementer's reading on #6058. That the lane's maintenance pass is one a
request at normal joins, while its dormant step is not, and the ranks above,
are the reviewer's and implementer's reading of the second quote on #6061.

## The lane marks what each checkout could free

The dormant step's hourly walk of registered workspaces and discovered
checkouts at `idle.dormantDays` writes one mark per checkout it reads, inside that checkout's unit, to
`$STIM_HOME/gc/marks/<hash>.json`, keyed by the canonical root. A mark holds
the outputs rung 1 lists there, with each Cargo `target/` as its own kind and
sizes from the disk-usage cache; the mark starts no size walk. It skips rung
1's in-use reads, so it takes no process listing and reads no other checkout:
a Cargo `target/` another process uses and a Metro store a running dev server
shares stay candidates, and a sweep reads them fresh before it deletes. It
also holds the newest activity the walk read, and the walk reads at
`idle.dormantDays`, independently of rung 1's pressure level:

- A checkout with something running records that as the keep reason on each
  candidate.
- A checkout idle past `idle.dormantDays` has its full reading, and a keep
  reason on each candidate when something other than activity keeps it
  (`maintenance.keep`, `idle.minutes` 0, unreadable evidence).
- A newer checkout records the newest activity read, or only its last Stim
  command when one ran within `idle.dormantDays`, which is a lower bound. Its
  settings are not read. A sweep reads activity and keeps again before it
  deletes.
- A mark is rebuildable: an unknown version or a file that does not parse
  reads as absent and the next walk rewrites it, so deleting the folder is
  safe. It is written with a temporary file and a rename.
- A successful owned Git worktree removal retires that root's validated saved
  marks, including the authorized original removal spelling and currently
  locked registry spellings whose native identity equals that exact Git root,
  captured before removal. Nested and unrelated
  roots are not included. Retirement runs before any later branch cleanup. Unlink is best
  effort; source-only reclamation, failed removal and uncertain missing or
  offline roots do not retire marks. An in-flight mark writer can republish
  this rebuildable record after retirement; its later sweep still requires
  current scope, root and device proof. Retirement adds no lock or tombstone.
- stimd's mark refresh deletes the mark of a root that is gone: realpath
  fails with ENOENT, a bounded stat confirms the absence and the root's volume
  is mounted. It logs one `gc_mark_dropped` info record. A root missing
  from a volume that is not mounted keeps its mark and logs one
  `gc_mark_refresh_failed`. Either way the root is retried quietly every
  10 minutes while it stays known, so one that comes back is marked again. Reason: deleted worktrees and temporary checkouts left marks
  that the refresh retried forever, about 1,400 failure records a day on a busy
  machine (#7480).
- A `dirtyAt` newer than the start of the checkout's reads stays, so a
  change seen while the walk read the checkout is not lost.
- Output rung 1 sweeps the recorded output paths, without a new candidate
  discovery. It rechecks current idleness, settings, devices, process/claim
  protections, worktree locks, output recognition and Metro sharing before
  deletion; the mark's activity is a lower bound, never permission to delete.
  Registered marks need no discovery topology read. Unregistered marks use
  the existing discovery policy with a required target set: only those roots
  and their repository sources are considered as children. It lists no
  sibling-parent folder and does no full discovery or source walk. Current
  git worktree membership and sibling/explicit-root recognition decide scope;
  a full-scan find never authorizes a mark (LLP 0004). Native
  identity is used for both targets and registered coverage. Repository Git
  commands have 3-second deadlines and bypass per-worktree path-cache probes;
  filesystem identity reads share the single outstanding-read slot. An
  unresolved route keeps the mark. Canonical root/output paths
  and their own recorded devices must still match. Each candidate records
  its device separately: an external checkout can have Stim outputs on the
  internal disk. Version 2 marks add that field; older marks are absent.
  An unreadable check keeps the outputs and records the reason on the mark.
- High pressure tries existing output marks first. Only while still short does
  it discover roots, refresh missing or expired marks with current checkout
  readings, and sweep successful refreshes. Critical and hard-floor output
  sweeps never refresh marks, and leave unmarked outputs alone. An unforced
  high sweep checks the latest disk level before refreshing, so a transition
  to critical skips the refresh. Daemon report mode uses known marks without
  deleting or updating them; explicit dry runs retain discovery previews.
- The automatic normal dormant pass uses its due-refreshed marks for
  non-Cargo build-output candidates instead of enumerating those outputs
  again. Missing, due or uncertain saved evidence keeps that family's outputs.
  Only selected checkouts read marks, at their disk-turn boundaries; an
  inaccessible unrelated registration does not stop healthy normal work.
  Current root and output identities/devices, scope, recognition and Git
  protections are checked before measurement and under the existing native-run
  and metro-start claims, together with the full current idle/pin/use checks.
  The current mark's due state and candidate device are checked again there,
  including after measurement or a yield.
  A saved path whose recognition changed stays without finding a replacement.
  The shared normal checkout/dependency inventory, normal Cargo discovery and
  policy, whole-worktree removal and explicit discovery previews are unchanged.
  A removal exception remains a failed rung, as before; accounting for bytes
  removed before a later removal failed is an existing separate limitation. Registered
  roots without marks are reported; unmarked discovered roots are not listed
  during a critical sweep.
- A mark is due after 10 minutes for activity under a day old, hourly for idle
  checkouts, and daily after `idle.dormantDays`. Dirtiness brings the interval
  to 10 minutes, never sooner. Unknown activity uses the 10-minute interval.
  These constants implement the approved generation policy; this selector is
  brought forward so high-pressure refresh does not invent a temporary TTL.
  The normal lane still walks hourly and publishes due marks. At normal
  pressure, a separate tracked worker request refreshes due known or cached
  census roots without discovery. Each complete root read holds one rank-6
  read-only disk ticket and has a three-second budget; it changes no reserve.
  High/headroom, critical and hard-floor work cancel only that mark operation
  and wait for its cleanup before taking ownership. An unanswered root leaves
  one in-memory position so the next batch starts after it. Ordinary lane and explicit
  item work wait for the bounded root. Off mode and shutdown cancel the request.
  When resolving a root returns ENOENT, the worker retries that root after
  ten minutes. The delay lives in memory and grants no cleanup authority.
  Fresh same-config history evidence preserves a Cargo-only holder's previously
  authorized nested targets and provenance; stale or changed evidence is dropped.
- The passes worker's existing history batch also observes mark freshness.
  Mark files are read once through bounded asynchronous reads and the same
  parser and scope policy the sweep uses. Invalid legacy or torn records
  still contribute no sweep candidate, and make diagnostic coverage partial.
  Missing, failed or timed-out inventory is unavailable, never a zero count.
  The owning daemon saves a small aggregate and at most five positively scoped
  overdue roots in its existing snapshot. `stim doctor` warns for those marks
  only when they were more than twice the effective generation interval old at
  the observation time. The interval follows the due-only writer policy in on
  mode; report mode retains its hourly normal-walk floor. Partial coverage omits totals. Definite
  exclusions from current discovery scope, including marks left by retired routes, do not make coverage partial.
  Other unproved routes remain conservative and omit totals. An observation older
  than the daemon's existing three-interval late-tick limit is unavailable.
  Reporting starts no discovery or size walk on the socket or doctor path.
  The same authorized batch optionally publishes saved-candidate coverage for
  outputs, dependencies and worktrees, deduplicated by kind and stored path.
  It reports cached known bytes, unknown-size counts and each subtype's own
  oldest generation, including a verified empty observation. Worktree sizes
  remain unknown when their producer saved no bytes. Missing subtype evidence
  is unavailable or partial; partial counters describe only verified saved
  identities and omit an empty total. Read coverage describes the saved file
  inventory, not never-marked filesystem roots. These counts and estimates are
  neither current deletion eligibility nor reclaimed bytes. Publication adds
  no path probes, discovery, sizing or ordinary status reads.
- The writer also recognizes untagged Cargo targets by the existing Cargo
  manifest/profile rules and marks targets in the holder's `apps/` and
  `packages/` children. The normal lane reads actual Git holders reached by
  its artifact scanner and publishes their own marks. A registered app's
  current buffered Git worktree metadata can authorize its exact holder's
  Cargo candidates, without authorizing the holder's other outputs. The
  helper may watch that holder; a watch grants no deletion authority. A holder
  reached through a recognized discovered nested app saves that app path in
  its existing mark. A targeted read must still prove the app’s current
  discovery route and current exact Git holder before authorizing only Cargo
  candidates whose parent still belongs to that exact Git holder. Independent
  nested checkouts stay outside this authority. Removed routes, missing apps
  and changed holders keep the target; old marks keep their existing scope
  behavior.
- Both Cargo pressure entrypoints consume saved target candidates. The
  planner and executor share the same action object in one isolate; its
  private mark proof is not serialized. A copied pressure action is kept.
  Execution rechecks the saved generation, current scope, target ownership,
  canonical root/target paths and devices before using the existing Cargo
  admission, process reads and locked remover. Planning authorizes one saved
  batch; execution reauthorizes only the selected root. Rewriting the mark makes an
  earlier action stale. Failed safety reads keep the target. High pressure
  tries known targets before refreshing due or missing marks while still
  high; critical and hard-floor pressure never refresh or rediscover Cargo
  targets. Unmarked targets stay. Acting size/cap passes use normal rules
  even under pressure, so measured sizes cannot bypass the saved pressure
  candidates; explicit read-only previews retain their pressure policy. The
  existing normal sizing, cap selection and scheduling remain unchanged.
  A build-headroom deadline cancels the same bounded Cargo refresh and
  leaves later holders and the next sweep unstarted; failed cleanup still
  propagates.
- The normal dependency phases save their raw linked/source inventories in an
  optional section of the existing mark, including younger checkouts that
  the normal dormant thresholds keep. Each enabled phase reuses its current
  discovered roots and inventory; disabling both normal thresholds starts
  neither discovery nor inventory. Dependency observations have their own
  timestamp. Output-only refreshes preserve that timestamp and any newer
  shared dirty watermark; dependency-only writes preserve the output
  generation. Missing or malformed optional evidence leaves output marks
  valid and dependency eligibility unknown.
- The acting normal dependency phases select their saved dependency
  generation inside the existing current Git-holder inventory. A missing or
  due subtype gets the existing complete inventory and publication first;
  failed publication keeps it. A fresh subtype supplies only its saved paths
  that remain fixed dependency locations of the current holder and keys.
  Partial saved selections never replace a complete generation. Scope,
  membership, path/device, current generation and dormant settings are checked
  before ranking and again through the existing claimed deletion recheck.
  Existing process, activity, tracked-file, pin, lock and size protections
  remain. Source eligibility starts from saved paths rather than
  probing for new trees; missing or due observations go through full normal
  collection before selection. Source grouping, current linked-worktree sharing,
  copied-from activity and exclusive warm claims remain required. Explicit
  previews keep their existing collection path.
- The scheduled normal worktree inventory also publishes an optional section,
  preserving actual clean/dirty facts separately from archive eligibility,
  HEAD/source identity, finish and activity times, exact last Stim use and
  its existing keep verdict. It writes no mark in a read-only preview.
  Newly observed Git activity or a finish event can select the worktree
  section's active cadence without advancing output or dependency stamps.
  All represented sections retain their independent dirty watermark.
- The acting normal worktree planner uses a fresh clean finished observation
  as a shortlist for the existing current reconciliation, reusing its current
  branch-status read. Dirty or unknown status, empty branches and opted-in
  pushed-idle cleanup retain their existing planner path. A fresh clean
  unfinished observation with unchanged HEAD and membership defers external
  completion until refresh. Omitted roots never publish partial generations.
  Missing or due observations use the complete current producer first;
  failed publication keeps a clean finished removal. Current saved scope,
  generation, identity/device and membership are checked under the existing
  removal claims in addition to the independent deletion, archive, grace,
  edit, pin and in-use safeguards. Saved data grants no merge or archive authority.
- Normal mark-first
  scheduling, per-candidate disk-turn yielding and yield ranking remain
  pending. The no-discovery guarantee applies to output rung 1 and Cargo
  pressure candidate selection, not the other maintenance stages or normal
  size/cap passes. `stim gc --dry-run` retains discovery previews.

Reason: planning dominates a pressure pass (rung 5's evidence loop took about
13,300 s for 0 bytes on the loaded MacBook), and every pass repeats the
walk the lane already made. Marks let a later sweep recheck and delete
without planning again.

Maintainer decision: "I really like all 6 points lets do them all!",
2026-11-20, #6059. The generation constants and pressure ordering are the
coordinator-approved design applied in #6081. Point 1 of the six is the split between a background
mark and a sweep that only rechecks and deletes.

Mark-only asynchronous layout reads, canonical-root reads and root-device reads
share the census reader's outstanding-read slot and a 3 second deadline per
checkout. A timeout or cancellation publishes no mark and retains the previous
complete one. A late native read cannot publish its result. Node's synchronous
filesystem calls inside the output checks (including regenerable-directory
metadata checks and the Metro package-name read) remain noninterruptible, so
this is an asynchronous-read deadline, not a hard bound on the whole mark.

## Saved candidate order

Rung and substep order stay unchanged. Within the stopped-output family,
individual saved paths go in descending cached-byte order, with kept paths
last. A known zero comes before an unknown size; ties and unknowns retain
input order. The bytes remain approximate yield hints, not exact space freed
or permission to delete. Ordering starts no size walk. Per-path output
actions name the saved folder in `target` and the checkout in `workspace`;
other action families and grouped workspace maintenance actions keep their
existing target meaning.

A candidate actually evaluated and refused gains a keep reason on its exact
kind and path until its checkout is marked again. Pressure clearing and a
healthy volume exclude candidates from that pass without a keep hint. The
synchronous keep update preserves the current mark generation, dirty time
and siblings. Mark-based read-only reports use the same saved order and current refusal
evidence without writing keep hints. Explicit force dry-runs keep their fresh,
grouped preview semantics.

Cargo pressure planning uses its existing saved-size order at every
entrypoint, with individual keep hints last. A cached measurement from before
an acting pressure trim attempt stays unknown until a newer measurement
exists. Sorting preserves the original action objects and their private
saved-mark proof. A newly read mark replaces old keep hints; the existing
per-candidate safety, lock and volume rechecks still decide whether to act.

## Each rung frees only the volumes under pressure

While disk sets the level, a rung deletes an item only when the path it will
delete lies on a volume under `disk.minFreeGb`, measured at the start of the
rung; a path or device that cannot be resolved is kept (invariant 8). The path is the one
deleted, not the workspace it belongs to: each build output, each owned or
parked device's data folder (the simulator's data path, or the AVD folders under
the storage roots its deletion searches), each cache and Cargo `target/`, each
`node_modules` or Pods tree, each worktree, and the roots of rung 6's Gradle
versions, TMPDIR leftovers and trash. A dormant workspace is taken only when
its Stim workspace folder, whose logs it archives, or an owned device's data
lies on such a volume, and loses only the devices there. Rungs 8, 9 and 10 take an item only on a volume
under the critical level (LLP 0003). Under disk pressure the
activity pass deletes only the outputs on such a volume of the workspaces it
stops; memory pressure alone idles every workspace and deletes none of its
outputs (The idle stop keeps build outputs). The ladder a build runs for its
headroom (LLP 0006) plans its Cargo trim at high and treats only the build's
volume as short. The Gradle, Kotlin and watchman stops relieve memory and are
not gated. `stim gc --pressure` treats every volume as short; `stim gc` at the
measured level is gated, its idle pass included.

The coordinator reads [#7692](https://github.com/appandflow/stim/issues/7692#issuecomment-8136616770)
to exclude device data as a trigger. When owned simulators or AVDs live on a
volume holding none of the four roots, low space there starts no cleanup.
A measured pass on another volume leaves those devices alone. Pool limits
and idle and dormant rules still apply. The same volume gate keeps checkout
dependencies and Cargo targets on an unmeasured volume. Size caps and cleanup
of finished or idle worktrees still apply.

Reason: deleting on a healthy volume
frees nothing where space is needed. A project on an external disk under the
high level made every tick clear the `node_modules`, outputs and caches of the
internal disk, and the level never cleared (#5877).

Chosen by the 2.0 reliability review and the fix for #5877, not by the
maintainer, following the reason LLP 0003 gives for rung 9.

## The 2-minute idle stop is for memory

The idle stage stops a workspace's dev server and shuts down its owned devices
after 2 minutes without activity, instead of `idle.minutes`, only while the
memory level is high or critical. Disk pressure alone leaves the idle stage at
`idle.minutes`, at most 15 minutes at critical (The idle stop waits an hour), in
the stim-daemon and in `stim gc`, a forced `--pressure` run included: the
2-minute stop needs memory measured above normal.

- Disk pressure keeps the 10-minute activity window of an agent-device command,
  in the stim-daemon and a measured `stim gc` for a workspace on a short
  volume, in a forced `--pressure` run for every workspace. Only the threshold
  for other inactivity stays `idle.minutes`.
- The ladder's rungs keep needing nothing of a workspace running. Under disk
  pressure alone a running workspace reaches them once the idle stage has
  stopped it at `idle.minutes`.
- Memory pressure keeps the 2-minute idle stage, rung 0, the end of deferred
  shutdowns and of the booted grace.

Reason: a stop frees memory, not disk. Over three days on the maintainer's
MacBook, 50 stops ran on the 2-minute clock, all from disk pressure alone; 31
freed nothing, 3 freed build outputs whose deletion did not need the stop, and
16 let a later rung delete the simulator a few minutes before the 15-minute
stop would have (#5998).

Maintainer decision: "I feel like we maybe too agressively stop metro / sims
on low disk, those are more RAM based I think no? Unless we need to stop the
worktree in order to free disk space maybe we should only stop fast on low
RAM?", then "lets do all 4", 2026-11-19.

## The idle stop keeps build outputs

The idle stage, at `idle.minutes` or at 2 minutes under memory pressure, stops
a workspace's dev server and shuts down its owned devices, and deletes no build
output. Its regenerable build outputs go at `idle.dormantDays` (One idle day
reduces a workspace), over `maintenance.workspaceOutputsMaxGb`, or under disk
pressure on their volume. Under disk pressure the idle stage deletes the
outputs of the workspaces it stops that lie on a volume under
`disk.minFreeGb` (every volume in a forced `stim gc --pressure`), and rung 1
takes those of workspaces already stopped, a registered workspace's
recognised Exact or tagged Cargo `target/` included, whole through the Cargo
delete (LLP 0005). A discovered checkout's `target/` stays with rung 3's
trims unless its linked worktree still faces high or critical pressure after them.
Predictive sweeps only trim. When memory and disk are both above normal, the idle stage gets both:
the 2-minute threshold and the short-volume delete. A locked worktree keeps
its outputs, as in every other step. The dormant step leaves the Metro store,
so a stopped workspace's store goes only
under disk pressure or over its cap. On Windows, where the dormant step cannot list
processes and so deletes no output (One idle day reduces a workspace), a
stopped workspace's outputs go only under disk pressure or over the cap.

Reason: with the 15-minute default of that time, a break cost a cold native rebuild while
the disk had room, and memory pressure, which lowers the threshold to 2
minutes, deleted outputs, which frees no memory (#6721). Idle workspaces now
hold their outputs' disk until dormancy; the disk-pressure steps reclaim it
when space runs short.

Maintainer decision: "cool lets work on those", 2026-11-30, approving the fix idea above: the idle threshold stops devices and servers only, and build outputs go at `idle.dormantDays`, under disk pressure on their volume, or over a size cap.

In that quote, "the fix idea above" is the fix idea of #6721.

Chosen by the implementer of #6721, not the maintainer: under disk pressure
the idle stage keeps its own short-volume delete instead of leaving it to
rung 1. Rung 1 reads the devices measured at the start of the tick, so it does
not take a workspace that the same tick stopped, and after a ladder pass that
freed nothing the next waits up to 15 minutes at high (A ladder pass that frees
nothing waits). The `stim gc --dry-run` preview counts those outputs on the
idle stage's action, as the acting run reports them.

## The idle stop waits an hour

`idle.minutes` defaults to 60: a workspace with no activity for an hour goes
idle, its dev server stopped and its owned devices shut down. The 2-minute
threshold under memory pressure (The 2-minute idle stop is for memory) and
`idle.dormantDays` do not change. For a workspace on a volume at the critical
level, the threshold is 15 minutes, or `idle.minutes` when that is lower. That
holds in the stim-daemon and a measured `stim gc`, and for every volume in a
forced `stim gc --pressure critical`. A measured `stim gc` reads the critical
volumes from the sample it takes just before the idle stage, so a volume that
turned critical after the run measured high counts too (#6740). On a volume at
high it stays `idle.minutes`.

Reason: at 15 minutes an ordinary break stopped Metro and the simulator, and the
next run had to revive both. Memory pressure still stops an idle workspace after
2 minutes, so the longer wait does not hold memory the machine needs, and its
build outputs already stay until dormancy (The idle stop keeps build outputs).

Maintainer decision: "can we update default to 60", 2026-11-30, quoted on [#6734](https://github.com/appandflow/stim/issues/6734).

Reason for the critical cap: the ladder's rungs skip a running workspace, and
the `STIM_LOW_DISK` gate refuses a run after one daemon tick. At 60 minutes a
workspace idle 30 minutes kept its build outputs below the hard floor, and a run
that the 15-minute stop would have admitted was refused (#6737).

Maintainer decision: "ok lets do 3", 2026-11-30, quoted on [#6737](https://github.com/appandflow/stim/pull/6737#issuecomment-7295701845), choosing the 15-minute threshold at critical disk pressure.

## The folders a build wrote are measured by the daemon

When a local native compile ends, whether it succeeded, failed or was cancelled,
the command writes a marker naming the project root it already holds, with no
read of the workspace. Every 30 seconds stimd starts its measure thread when
markers exist and no measure job runs. The job walks only for a root this Stim
home has registered whose bounded canonical path is still the marker's root (a
difference of case alone counts as the same root on macOS and Windows only when
the root itself is a real directory, not a link), and
drops a marker for any other root, an unreadable marker file, or a marker over
an hour old, without a read inside that root. A workspace layout that cannot be
read keeps the marker and measures nothing for that root. An expired marker is
dropped, and those folders are measured again at the next build end or when
`stim gc` reports; the hourly size scan refreshes only the Cargo `target/` sizes
it measures (The ladder runs by yield). The disk-usage cache is keyed by the exact path string, so each folder is
walked and keyed as the gc worktree report spells it, the registered root joined
with the name as enumerated; the canonical path only bounds what may be walked. A
case-only redirect through a replaced ancestor on a case-sensitive volume is not
detected and only changes which folder's size is shown. A Windows 8.3 short-name root
differs by more than case, so that workspace gets no build-end measurement. For a known root it walks the build output folders the gc
worktree report measures (inside the workspace, a Cargo `target/` included) and
the Stim workspace folder, through the disk-usage cache with the cache bypassed,
then removes the markers it listed before the walk. A build that ended meanwhile
leaves a newer marker, which stays. Every read of the workspace goes through the
census's bounded reader, so an unresponsive mount cannot hold shutdown: a read
that does not answer ends the pass and keeps the markers. A pass that leaves its
markers doubles the wait before the next one, from 30 seconds to four minutes.

The measure thread is not gated by host load, so a marker is measured at any
level and waits only for the walk claim: a held claim keeps every marker for the
next period. The walk is the same one the thread already runs: one at a time,
under the walk claim, with a time limit. The cache numbers feed `stim status`,
Desktop and the `stim gc` worktree report. No deletion, reduction, refusal or
build admission is started by them: the pressure ladder reads them to order its
Cargo trims, from the latest recorded size of each target whatever its age
(a size older than the ladder's last attempt on that target counts as unknown;
the trims themselves plan from structure), and the size scan reuses a
`target/` size at or under the cap, which can only hold a trim back (see the
cap rule below); the
caps read only the size scan of their own pass, the
dependency ranking reads only `node_modules` and Pods entries, which this job
never writes, and the headroom estimate (LLP 0006) reads the build ledger.

Maintainer decision, 2026-11-14: "Yes, add it", in answer to the proposal to add
a size measurement at the end of each build to the second pull request for this
issue (#5759).

Maintainer decision, 2026-11-15: "For rest for with ur recs", which accepts a
marker plus a 30 second timer with no protocol change, no cap check brought
forward when a measurement crosses a cap, no use of the measurement in the
headroom estimate, and no new setting (#5759).

## A size walk that times out reports what it measured

The Cargo remover, the idle and dormant stages, rung 1's output delete and the
`stim gc` workspace output clear size what they delete in a way that keeps
partial results. A walk stopped at its deadline reports the bytes of the
top-level entries it finished, marked `partial` ("at least" in text), instead of
nothing. Callers that decide what to delete or trim from a size still treat a
timed-out walk as unknown, so the lower bound changes only what is reported.

How the walk runs depends on the number of top-level entries, counted with one
directory read. Up to 100, it runs `du -sk` once per entry, one after another
under one shared deadline, and adds up the entries that finished. Discovery and
metadata reads consume that budget too; the filesystem calls themselves are not
interruptible, so a stalled mounted volume can still delay returning. Above 100, it
runs one `du -k -d 1` and sums the entry lines printed before the deadline. The
split exists because macOS du writes to a pipe in 4 KB blocks (about 105 lines),
so a single walk of a small folder stopped early prints nothing, while a large
folder with many subdirectories has already printed whole blocks. BSD du emits
intermediate rows only for directories: a flat folder with over 100 files can
still report zero partial bytes before the final total; GNU du writes each line as it finishes.
Per entry costs about the same as one walk on a few dozen entries and three to
five times more on several hundred (measured on macOS, warm cache: 16 to 27
entries 0.04 against 0.06 s and 0.79 against 0.80 s; 667 entries 0.23 against
1.26 s; 1,037 entries 0.76 against 2.47 s). A file hard-linked into two
top-level entries would count twice on the per-entry path, so a folder with a
top-level file that has another link takes the single walk, which counts it
once: a Cargo profile, whose binaries are hard-linked into its `deps/`, is that
case. A link shared by two top-level folders still counts twice; pnpm's links
point into the store outside the folder, so the layouts Stim deletes do not hit
it.

Maintainer decision, 2026-11-20: "Can timed out scan report the bytes it
measured when it timed out, but still flag it as incomplete" (#6067).

Maintainer decision, 2026-11-20: "ok do it", on the proposal to walk folders of
up to about 100 top-level entries with one `du -sk` per entry under one deadline
and larger ones with a single `du -k -d 1` (#6067).

## One idle day reduces a workspace

A workspace with no activity for `idle.dormantDays` (default 1) is reduced to
its minimal size at every level: build outputs, owned devices, logs archived,
and in a linked worktree `node_modules` and Pods.

The stim-daemon runs the build output step and then the dependency step at most
hourly at every level, in its maintenance lane, in turn with the ladder's disk
passes (One task runs every gc deletion), and `stim gc` on each run. Build outputs go only by the
full evidence, for a registered workspace as for a discovered checkout: Stim
activity, source and git writes, and processes running from or working in the
checkout, its git checkout as a whole for an app nested in one. A locked
worktree, or one git cannot list, keeps them. Where the running processes
cannot be listed, always on Windows, that evidence cannot be read, so no
output goes for dormancy there; ladder rung 1 still takes them under
pressure, except a Cargo `target/` and a locked worktree's. Each output is
measured before the workspace's native-run and metro-start claims are taken,
checked again under them, and removed one at a time; a recognised Cargo
`target/`, untagged included, goes whole under the checks of LLP 0005 (The
dormant reduction deletes an idle target whole). A removal puts its parent
directory's modification time back, so the next output and the dependency step
do not read Stim's own removal as a source write. Linked dependency removals
likewise restore the parent's modification time for later rungs. The Metro transform cache is
not a dormant output: every worktree of the app shares it, so one idle
worktree would empty it for the one in use. Report mode runs the same
checks and acts on nothing.

Reason: until #5968 a machine that relied on the daemon kept idle build outputs
until the disk reached high, and the first daemon version of this step (#5966)
took outputs an external Gradle build was using. Chosen by the coordinator and
the review of #5966, not by the maintainer.

Maintainer decision: "I think projects not touched for like 1 day should be
reduced to minimal size", 2026-11-11.

Maintainer decision: "Need to be more aggressive in our resources reclaim, i
dont want to have computers in this situation again", 2026-11-11.

Wherever the stages and the ladder read discovered checkouts (the dormant
stage's output and dependency steps, and the `stim gc --dry-run` preview of
rung 1), they also read every root a Stim command recorded a
workspace for (`workspaces/<id>/workspace.json`) that has no registry entry,
still exists, and holds no registered project. Such a root is
judged idle by the full evidence, as a discovered checkout is, since most
commands run in an unregistered root do not record their use. A registered app
inside a worktree covers that worktree instead, so a recorded worktree root
never takes the trees of an app in use. Saved output marks of such a root are
authorized like a registered root's, so the daemon's dormant pass removes its
outputs as `stim gc` does. The stimd output sweep of the pressure ladder still
rechecks each mark against the registry or targeted discovery and keeps such a
root's outputs.

Reason: `stim worktree warm` at a repository root records use of the root but
registers only the app it finds, and older Stim versions dropped the app's
registry entry on an idle stop while the root's record stayed. Discovery treats
every recorded root as known, and the gc marks and the worktree check already
read recorded roots, so without this the stage reached none of them (#6203).
Chosen by the implementing lane of #6203, not the maintainer.

## The main checkout goes last

Every stage that reduces both kinds of checkout takes linked worktrees before
the source (main) checkout, longest idle first within each. After a main
checkout's dependencies are deleted, `stim worktree warm` in a linked worktree
says on stderr that the source has no installed dependencies to copy, and
`stim status` shows the same, until they are installed again.

A main checkout's `node_modules` and Pods go only after those of every linked
worktree: after no activity for `idle.sourceDormantDays` (default 7, 0 for
never), at any level, or, for a tree above `disk.criticalDependencyMinGb`, at
critical after the pressure idle threshold (Only critical takes linked
worktree dependencies).

Activity is the newest of a Stim command, a source file write, a git index,
HEAD or reflog write and the last commit, in the checkout and in every Stim
workspace in it, and a `stim worktree warm` that copied from it when the warmed
app has a Stim workspace there. Reading files in an editor, with no process
working there and no write, is not activity.

It is kept while a process works in it or names a path in it, an agent session
works in it, an app in it is in use or pinned with `maintenance.keep`, a warm is
copying from it, or a linked worktree of the same repository has a symlink at
the same relative path that resolves into the tree. The tree must be a real git-ignored
directory that is not a mount point, and at the 7-day rule it must have been
measured. The deletion holds the warm claim of the checkout exclusively, and the
native-run claims of the root and of every workspace in it.

Reason: new worktrees are warmed from the main checkout, so keeping it installed
is worth more than keeping any one worktree installed, and a warm must never
copy from a tree that is being deleted.

Only the same-path link is checked. `stim worktree warm` never links a
worktree's dependencies into the source, so a link elsewhere is a hand-made
layout; deleting under it breaks that worktree's install until it reinstalls.

Maintainer decision: "Yes do all 4", 2026-11-29, approving the removal of the
two-level link scan and its 2,000-entry hold, among four audit simplifications
(#6682).

`maintenance.olderThanDays`, the age of the age sweep, defaults to 3 days. The
simulator runtime keep (LLP 0002) still uses at least 7 days.

Maintainer decision: "Is 7 days for age sweep a bit much, maybe 3", 2026-11-12.

Maintainer decision: "Do we have diff rules for worktrees vs main checkout i
think we should prio cleaning up worktrees, then main since this is what new
worktree are created from, ideally it will also be clear that when a main
checkout is cleaned it should be rebuilt first", 2026-11-12.

Maintainer decision: "I think we should consider deleting main checkout deps
and pods on critical", 2026-11-12. #6025 and #6962 superseded it; #7458
brings it back as rung 10's last tier (Only critical takes linked worktree
dependencies).

Maintainer decision: "I think a main checkout could also be considered idle but
with maybe like 7 d", 2026-11-12. Maintainer decision: "I meant deps yes",
2026-11-12: the 7 days apply to dependencies, not build output.

Maintainer decision: "2 min is good, yes to rest", 2026-11-12, for the idle
window at critical and the editor-reading rule.

The setting name, the definition of
activity, the 7-day floor on the runtime keep and the mount-point rule were
chosen by the coordinator and the reviews of #5540, not by the maintainer.

The hourly size scan reuses shared, leftover and registered cache sizes for
6 hours. For each capped category (build, Metro and Swift compilation), reuse
requires a complete cached measurement under 6 hours old for every existing
entry and a total at or under the nonzero cap, decided once before the scan's
walks; otherwise the whole category is measured fresh. Uncapped
categories and a cap of zero use the age limit alone. Cargo targets reuse sizes
at or under their cap for 6 hours while the `target/` directory's mtime is not
newer than the measurement; over-cap targets, and a target that gained or lost
a direct entry since (a build that recreated a profile), and a target Stim
trimmed since are measured fresh. A Stim trim forgets the target's saved size
because its profile trims keep `.cargo-lock` and move no `target/` mtime. Growth inside an existing profile moves no mtime
and makes these sizes stale low, delaying a trim safely; fresh over-cap totals avoid
stale high sizes trimming more after removals. The mtime check keeps
"Where the disk goes" and the rung 3 order from showing a target Stim already
emptied at its old size (#7444); the gc worktree report's build-state sizes
already applied the same check (`unchangedSince`). The mtime
check was chosen by the implementer of #7444, not by the maintainer. The folders a Cargo trim will
remove still get fresh walks, since stale low there could delete more. Other
Stim homes and private machine-cache report folders reuse sizes for 1 hour;
either stale direction affects display only. An acting `stim gc` plans its
caps from the same scan, so it too can leave a cache that grew past its cap
for up to the 6 hours. The 6 hour and 1 hour maximum
ages and the under-cap reuse rule were chosen by the implementer of #6389,
not by the maintainer.

The maintenance pass plans its cap trims (workspace outputs, the build, Metro
and Swift compilation caches, and Cargo targets) only from a measurement that
succeeded in that same pass: the size check, or, while host load defers it,
the Cargo-only cap measurement, which plans only the Cargo caps. A pass whose
size check did not run or failed plans no cap trim, and leaves the trims that
the last measuring pass kept in the plan until a pass that measures; a
Cargo-only measurement replaces them with its Cargo trims alone. The sizes
saved in the maintenance state from earlier passes never decide a trim: an
acting `stim gc`, a ladder trim or the idle stage can shrink a cache without
updating them, and a cache refilled since then would be trimmed or emptied
whole on the old, larger size. The same-pass rule does not cover a disk pass
that takes the turn between the measurement and the trim (One task runs every
gc deletion); the worst case there is evicting more of a regenerable cache.
Chosen by the implementer of #6497, not by the maintainer.

## A dependency tree's size holds until its clone group changes

A `node_modules` or `ios/Pods` measurement is reused while the tree's install
signature (inode and mtime of its root and install markers) is unchanged: for
6 hours in any case, then up to a day while its clone group is unchanged, and
never past a day. The clone group is the same relative path in every checkout
of the repository, the main checkout and each linked worktree, read from git's
own files without running git. Its stamp, a hash of each member's path and
install signature, is taken before the walk and saved in the size cache entry
beside the signature. The daemon's dependency scan reads the members'
signatures through its bounded reads; a caller that supplies a bounded
signature without a stamp records none, which reads as changed.

Reason: a tree's private size changes without the tree changing when the
checkout it was cloned from reinstalls or is warmed from again, or when a
sibling clone is removed or reinstalled. Each of those changes a member's
signature or existence, so an unchanged stamp means nothing Stim can relate
changed. Removals and reinstalls make a cached private size read too small,
which under-reports what deleting frees and deletes nothing wrongly. The only
case that reads too large is the source checkout right after `stim worktree
add` or a warm clones from it. The ordinary dormant stage uses that private
size for up to 6 hours, which mattered little while a main checkout needed 7
idle days. Rung 10's main checkout tier acts after 2 idle minutes, when such a
clone is likely, so it uses a private size only while the recorded stamp still
matches, whatever the measurement's age. A sibling removed since the
measurement, including by rung 10's linked tiers in the same pass, also
changes the stamp, so that tree waits until the daemon walks it again once the
measurement is 6 hours old. Its size then reads too small, not too large, but
the stamp cannot tell a removal from a clone, so the tier keeps it. Rung 10
also requires private bytes for eligibility and counts the volume's gain after
deletion. The day bounds clones made outside Stim that no member records.

Maintainer decision: "can we avoid remesuring when we know smt didnt change
tho?", 2026-11-25 (#6378).

Maintainer decision: "lets do it and also see if we can improve caching and set
a bigger max age like maybe 1 day", 2026-11-25 (#6378).

The 6 hour floor for a changed group was chosen by the implementer of #6378,
not by the maintainer: the daemon scans every 10 minutes, so re-walking on
every group change would walk a busy repository's trees more often than the
old 6 hour expiry did.

`stim worktree list` sizes a linked worktree as its `node_modules` and
`ios/Pods` under this rule plus a walk of the rest of the worktree when that is
over an hour old, or sooner once the worktree root, its root `target/` or a
fixed build output folder (`ARTIFACT_DIRS.build`) has an mtime newer than the
walk. Reason: ignored build output in the rest changes by gigabytes without
moving git or any install signature, so no cheap signal holds it longer than
the hour, and a build that creates or empties one of those folders moves an
mtime (#7444). Growth inside an existing profile and build output elsewhere (a
nested app's `.build`, `android/app/.cxx`) move none of them and wait for the
hour, which keeps the check to a few stats per worktree in the listing's
foreground. The root's mtime also moves when a top-level entry is added,
removed or replaced, so an active worktree is walked again more often. The
mtime check was chosen by the implementer of #7444, not by the maintainer. A worktree with a project-local `.pnpm-store` is walked whole hourly,
because real-size counts a file shared between two measured paths as private in
neither, and the store shares its files with `node_modules`. So is one whose
`node_modules`, `ios` or `ios/Pods` is anything but an absent path or a plain
directory: a symbolic link, which the whole walk does not follow and a split
walk would count twice or outside the worktree, or a path that cannot be read. The rest is
measured as its top-level entries, so the same holds for a file linked between
two of them; real-size takes directories only, so a top-level file with one
link counts its allocated bytes, overstating a clone. Both errors are bounded
by files a regular worktree rarely has. The composition
and that fallback were chosen by the implementer of #6385, not by the
maintainer.

A worktree whose walk left part of it out (an unreadable entry, or a volume
that cannot report private sizes, mounted inside it or at a top-level entry)
lists its sizes as lower bounds, "at least", and so does every total that
includes it, in the listing, its JSON and the doctor note (#6415). Reason: the
private bytes of the rest are still measured, and a lower bound tells more
than an unknown size. The JSON field names (`partial` on a worktree and a kept
group, `realPartial`, `removePartial` and `keptPartial` on a summary) were
chosen by the implementer of #6415, after `freedPartial`.

The listing totals a saved size past those rules as it totals a fresh one. The
row prints the size's age, and the summary line counts such sizes and gives the
oldest one's age, with a pointer to `--refresh`. `--refresh` walks them in the
foreground before printing, through the detached job's code, walk claim and
two-minute budget. A size it cannot finish, because the budget ran out or
another process holds the claim, keeps its age as without the flag. Reason: a
total that mixes old sizes reads as current; naming the old ones keeps the
total and the cost of the listing unchanged, and the flag lets a caller who
needs current numbers wait for them ([#7464](https://github.com/appandflow/stim/issues/7464)).

Maintainer decision: "Ya maybe can just mention the age of old ones", 2026-12-17 (#7464).

Maintainer decision: "maybe a flag to refresh sizes?", 2026-12-17 (#7464).

A size counts as old when its worktree has a part these rules would walk again,
not when its oldest part is over an hour old: a `node_modules` size can stay
valid for a day, so that age alone would count rows `--refresh` cannot change.
That reading and the JSON field names (`stale` on a worktree, `stale` and
`oldestStaleMeasuredAt` on a summary) were chosen by the implementer of #7464.

## No step samples a tree for hard links

No step samples a `node_modules` or Pods tree whose private size is unknown
to see whether its files are hard links into a package store. The dormant
step takes such a tree of an idle linked worktree after the measured trees,
and the 7-day source rule keeps such a tree of a source checkout, as for any
tree of unknown size. The link sample and native package records an earlier
Stim wrote beside the size cache (`<hash>.links.json`, `<hash>.native.json`)
stay until the status cache sweep deletes them with their checkout.

Reason: the sample protected no user data, only a low-yield delete of a
regenerable tree. At worst pnpm relinks a deleted tree from its store on the
next install. The sample cost a sampler of about 450 lines, a `.modules.yaml`
parser, a check for native build output with documented misses and two locked
records per tree.

Maintainer decision: "Like if wr detect it is links", 2026-11-18, quoted in
#5942. It added the sample.

Maintainer decision: "Yes do all 4", 2026-11-29, quoted in #6685, answering
an audit of cleanup rules whose first candidate drops the sample. It replaces
the 2026-11-18 decision.

## Links

- Issues: #5492, #5512, #5524, #5877, #5933, #5942, #5998, #6011, #6025, #6063, #6067, #6685, #6962, #7480. Pull requests: #5514, #5540.
- Code: `packages/stim-cli/src/policy/checkout-order.ts`,
  `packages/stim-cli/src/workspace/source-dependencies.ts`,
  `packages/stim-cli/src/stimd/passes/artifacts.ts`,
  `packages/core/state/settings-registry.ts` (defaults),
  `packages/stim-cli/src/daemon/ladder.ts` (rungs),
  `packages/stim-cli/src/commands/gc.ts`.

## Filesystem history makes marks dirty

On macOS, one packaged `stim-fsevents` child of stimd replays filesystem
history and then streams changed checkout roots. The watched roots come from
current authorized marks, grouped by their recorded source device; newly
unmarked roots are already due.
A root-list change replaces the watch with a
new generation. Output indexes belong only to that generation, and older
output cannot index the replacement list or advance its checkpoint.

Watch membership is read on the passes worker, including bounded asynchronous
checkout identities. A cancelled or timed-out filesystem read retains that
isolate's single pending-read slot. Git cleanup failures use the daemon's
existing containment policy, including during shutdown.

The passes worker persists each batch's `dirtyAt` updates before acknowledging
it. Publication and dirty updates use the same isolate's synchronous
read-modify-write, so a change during a mark's reads survives publication. Only
that acknowledgement lets the main thread atomically replace the per-device
UUID, event id, timestamp and root membership in `gc/fsevents.json`. A failed
write keeps the old cursor for replay. This orders process-crash recovery;
ordinary atomic renames do not promise a power-loss transaction across files.
Build-end measurements consume only their captured marker batch after a strict
dirty acknowledgement; failed mark I/O leaves that batch for the timer backoff.

The helper purges history whose UUID changed, whose cursor is ahead, whose
saved timestamp is missing, future or over two hours old, or whose event stream
reports lost events. The caller dirties that device's roots before storing the
new cursor. History remains a refresh hint: a parent renamed away and back or
a snapshot restored with the same UUID can hide changes. Generation TTLs stay,
and a sweep's deletion rechecks do not change.

A missing, mismatched, failed or unavailable helper makes each known root dirty
once, then Stim activity and generation TTLs supply the fallback. Status names
that source and reason, and doctor reports a binary digest mismatch. Shutdown
closes helper stdin and waits for its exit. EOF also ends it if stimd dies.

The npm package includes one signed universal helper, pinned by release version,
zip SHA-256 and binary SHA-256. Release preparation downloads and verifies it;
stimd verifies the binary once before spawning it. It is never downloaded or
compiled at runtime. A source checkout fetches it with
`node scripts/fetch-fsevents.mjs`.
The CLI declares this private helper in pnpm's `publishConfig.executableFiles`
so packing preserves executable mode without exposing another public command.
Both release paths verify mode 0755 and the pinned binary digest from the packed archive before publishing.

## Opt-in Apple service restarts

[#6256](https://github.com/appandflow/stim/issues/6256) approves this narrow
exception to signalling only Stim-owned processes. It belongs to the separate
root helper in Stim Host, not the cleanup ladder or owned-device teardown.

Maintainer decision: "would it be safe to have stim restart it automatically, it could keep a list of problematic services", 2026-11-24.
Maintainer decision: "Can we do this", 2026-11-24, on the privileged helper in Stim Host.app.
Maintainer decision: "Sounds good, if helper isnt setup and we detect high usage from a process ti could kill can we suggest the command to run to setup the helper", 2026-11-24, accepting the design below.
Maintainer decision: "lets do both", 2026-11-24, for the Desktop toggle and the CLI flag.
Maintainer decision: "Setup command only (Recommended)", 2026-11-24, choosing that the advice without a helper prints only the setup command and drops the one-off kill command.
Maintainer decision: "That should be a candidate for our cleanup automatic", 2026-11-27, on fseventsd, after Stim Desktop showed "fseventsd uses 82.68 GB" with the advice `sudo killall fseventsd` ([#6600](https://github.com/appandflow/stim/issues/6600)).
Maintainer decision: "using our priviledged helper (should be installed right?)", 2026-11-27, on the same fseventsd advice.
Maintainer decision: "so if updating is pretty easy and can be done automatically we prob dont need to separate the process list", 2026-11-27 ([#6604](https://github.com/appandflow/stim/issues/6604#issuecomment-7234079580)), dropping a signed policy file for the service list: the list stays compiled into the helper and Stim Host updates itself.

Registration is opt-in through the signed Stim Host executable, using
SMAppService.daemon and an embedded LaunchDaemon plist with BundleProgram.
An administrator approves it under Login Items & Extensions. Both Desktop
preferences and service install/uninstall --helper use that executable; these
flags affect only the helper. Install --helper first installs or updates the
pinned signed release in ~/Applications as the full service install does, so a
Mac that never installed the server service, or installed it before a
helper-capable Host, still registers
([#6297](https://github.com/appandflow/stim/issues/6297)). It replaces only the
bundle: a server already running from the old one keeps running until its next
restart. Uninstall --helper downloads nothing. Desktop does not download Stim
Host; for a missing or too old one it shows that command.

stimd can keep an installed Stim Host current. At each start, which every engine
update causes, it installs the pinned release over a `~/Applications/Stim
Host.app` whose version is older, through the same download, digest and
signature checks. Every Host install, from stimd or a command, takes a
machine-wide lock in `~/.stim/machine/host`, so the stimds of several Stim
homes and a concurrent `stim service install` do not swap the bundle at once. A failed attempt
retries hourly until one succeeds. It never installs Stim Host on a Mac that
has none there, never downgrades a newer one, and updates only when
`engine.autoUpdate` is `on` or `auto`; under `auto` it updates Host even
for an engine that does not update itself, such as a global npm install,
because the Host should match whichever engine runs. Under the default `off`
(LLP 0012, "Engine updates are opt-in") stimd leaves Host alone, and `stim
engine status` names the older Host and the setting under which stimd installs
it at its next start. It names no install command: `stim service install`, with
or without `--helper`, also installs or registers a service. Replacing the bundle under running processes
is safe: on the maintainer's MacBook on 2026-11-27 the registered helper
kept running when a notarized same-team build replaced the bundle, and the
server launched by `stim-host` runs node, not the bundle's code.

The helper exits when its own executable is replaced, so launchd's KeepAlive
starts the new binary. It records its path and device and inode at start, and
at the end of each sample cycle, never between a restart attempt and its
result, it checks that path. A missing path, which the two renames of an
install leave for a moment, keeps it running. A different regular executable
file must show the same inode, size and modification time on two cycles in a
row, so a copy still being written does not end it. It then writes an
`update` event to its log and exits 0. Cooldowns are already durable and come
back from the log, but the sample windows start over, so a service over a
limit needs another 10 minutes. launchd's `ThrottleInterval` of 60 seconds
bounds a relaunch loop if the new binary cannot run. On 2026-11-27 a 0.2.0
helper killed after such a swap came back on the new binary, still
registered, with no approval prompt ([#6604](https://github.com/appandflow/stim/issues/6604#issuecomment-7234079580));
the next boot or login after a swap was not tested. A helper from a release
before this rule, such as 0.2.0, keeps its old binary until a reboot or
`sudo launchctl kickstart -k system/dev.stim.host.helper`.

The release preflight runs `scripts/host-release-check.mjs`, which fails when
`packages/server/host/` changed since the `host-v*` tag of the pinned release,
so a stim release never ships helper changes without a Host release. Tagging
`host-v*` stays a maintainer step. The helper has no listener, Mach service, socket
or request file. It does not accept targets, paths or thresholds from callers.
Its registration is independent of daemon.mode and STIM_HOME until unregistered.

Only the exact system executable paths of PerfPowerServices, mds_stores,
mdworker_shared, photoanalysisd, mediaanalysisd and fseventsd qualify. These
paths were checked on macOS 27.0 (26A428), the first five on 2026-11-24 and
fseventsd on 2026-11-27. New entries go at the end of the list because log
lines record a service by its index. Once a minute libproc samples CPU time,
RSS and physical footprint. Memory is the larger of RSS and footprint, because
RSS leaves out compressed and swapped pages: on the maintainer's MacBook on
2026-11-27 fseventsd had about 10 GB RSS against a 77 GiB footprint, 67 GiB of
it compressed, after nine days up ([#5910](https://github.com/appandflow/stim/issues/5910)
covers an earlier 52 GB case). More than 150% CPU or 2 GiB of memory for 10
continuous minutes qualifies one process for SIGTERM; a changed identity, missing sample,
sample gap over 90 seconds, or recovery resets the relevant window. CPU and
memory each need their own continuous window. The helper verifies path and
start identity again immediately before signalling. Nothing else is signalled:
WindowServer, launchd, coreaudiod and CoreSimulator stay outside this exception.
Restarting fseventsd makes every FSEvents client, such as Metro, Watchman and
Spotlight, rescan the folders it watches once; launchd starts fseventsd again
at once.

A service gets at most one attempt per hour across all its instances. The
helper syncs an attempt before signalling and restores cooldowns from its
root-owned log after restart; a crash between the receipt and signal costs an
attempt rather than allowing another. Rotation carries cooldowns into the new
log. A root-owned lock prevents multiple helper instances. The helper opens
only root-owned regular logs without symlinks under a
root-owned non-writable directory. Logs are readable by other users and rotate
at 4 MiB, keeping one previous file. Samples, attempts and signal outcomes are
JSON lines; reporting uses successful signal outcomes from the last hour.
This reports a restart request, not proof of launchd's replacement.

stimd's Apple service sample leaves fseventsd out. Its advice comes from the
memory culprit report, which reads footprint from `top` and prints the same
setup command, so the advice is not printed twice. The advice needs a pinned
Stim Host whose helper lists fseventsd, 0.2.1 or later
([#6604](https://github.com/appandflow/stim/issues/6604)).

Only the home maintenance pass samples Apple services, reusing its process
table for device activity. stimd names an allowlisted process over either limit
on two consecutive samples and logs the same advice status shows: stim service install --helper.
Status reads these observations for up to ten minutes and never warns from its
own process sample. stimd never sends a signal to these services. An enabled
helper's recent restart receipts appear in plain and JSON status and daemon logs. An approval-pending helper remains
eligible for the advice because it cannot run yet. Registration suppresses
warnings only with a successful heartbeat less than three minutes old. The
helper atomically refreshes `/Library/Logs/Stim/helper.heartbeat` each cycle,
including errors; transient failures retry in the helper loop. A stale, missing
or failed heartbeat names the health problem and `/Library/Logs/Stim/helper.err`.
Registration checks are cached in-process for five minutes; a cached registered
state is rechecked when its heartbeat is unhealthy. Readers scan only
the tails of the current and rotated logs for restart results. stimd logs each
restart once and warnings only when they start or their state changes.

Chosen by the implementer within the issue's approximate limits: strict
threshold comparisons, separate CPU and memory windows, the 90-second maximum
sample gap, durable attempted-restart cooldowns, log rotation size and retention,
and reporting the last hour. For #6600: the 2 GiB limit for fseventsd, the CPU
limit applying to it as to the others, and footprint counting for every listed
service, not only fseventsd. Footprint can only raise the measured memory, so
a service that qualified before still qualifies. For #6604: updating only an
older installed Host and never downgrading one, since the stimds of worktree
builds and scratch homes share the real `~/Applications`; reusing
`engine.autoUpdate` `off` as the opt-out (now the default, LLP 0012); the hourly retry; the two-cycle
settle check; and one lock for every Host install. No settings are added.

Code: [helper](../packages/server/host/stim-host-helper.c),
[policy](../packages/server/host/helper-policy.h),
[ServiceManagement bridge](../packages/server/host/helper-service.m),
[CLI and reporting](../packages/stim-cli/src/apple-services.ts),
[fseventsd advice](../packages/stim-cli/src/memory-culprits.ts),
[Desktop preferences](../apps/desktop/Sources/StimDesktop/Views/AppPreferencesView.swift).

## A report asks git each question once

A gc run or daemon pass that only reports keeps its shared git reads for the
whole run: the dependency pass lists worktrees without dropping them, so the
plan's worktree sweep and the report's second sweep share every answer. Within
that scope one `git worktree list` serves every checkout whose `.git` leads to
the same repository, a worktree's merge state is read once for its HEAD and the
default branch's commit (a moved branch is read again), and the source walk asks
`git check-ignore` once per depth (LLP 0004). An acting run still drops the
reads before and after every action and under every workspace lock, so the
checks a deletion relies on are read fresh at delete time.

The check that a saved mark's checkout is still in scope never uses that scope:
it asks git itself. One check asks once per repository, not once per registered
worktree. A registered app below a worktree root shares that answer only on the
root's own device and with no `GIT_*` variable that changes how git finds a
repository; otherwise git is asked from the app. A nested app's holder is looked
for only through registered roots whose real path is inside the marked checkout
(#7616). One round of the mark refresh shares those answers between its marks,
because it only writes measurements; a mark's own check before a deletion starts
from no answers.

Maintainer decision: "can scan like stream in, and is it possible to further reduce git calls", 2026-11-27 ([#6615 comment](https://github.com/appandflow/stim/issues/6615#issuecomment-7235268076)).

Reason: on the maintainer's MacBook (258 projects) `stim gc --dry-run --json`
ran 6,617 git commands in 225 s, about 4,200 of them with the same folder and
arguments as an earlier one, because the dependency pass dropped the scope between the two
sweeps. The keys and the per-depth batch are the implementer's choices.
