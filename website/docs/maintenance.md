---
title: 'How cleanup works'
sidebar_label: 'How cleanup works'
description: 'What Stim stops and deletes by itself, when, and the settings that change it'
---

import StimTabs from '@site/src/components/StimTabs';
import PromptBox from '@site/src/components/PromptBox';

:::note[Command examples]

Commands use `stim`. If it is not installed globally, replace `stim` with
`npx stim`.

:::

Stim's background process, `stimd`, stops what is idle and deletes what can be
rebuilt: build outputs, caches, the simulators and emulators it created, and
worktrees whose work is merged. Your source, unpushed commits and anything in
use stay. It is on by default and off in CI. Preview what it would do now:

<StimTabs code="stim gc --dry-run" />

The preview answers from the report `stimd` keeps fresh, the same one Stim
Desktop shows, and says how old it is. Add `--refresh` to measure again now,
for example right after adding or removing worktrees.

## Phases

A workspace moves through these as it sits unused:

| Phase    | Starts                                                                                                          | Setting (default)               |
| -------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------- |
| Idle     | 60 minutes without activity                                                                                     | `idle.minutes` (60)             |
| Dormant  | 1 day without activity                                                                                          | `idle.dormantDays` (1)          |
| Finished | 2 hours after it last changed or finished, for a linked worktree that is merged or whose pull request has ended | `gc.worktreeGraceMinutes` (120) |

Activity is a Stim command, a build, a Metro request, an agent-device command
or input to a device; for dormant, also a file or git write or a process in
the checkout. App logs do not count. A clean linked worktree with no commits of
its own counts as finished.

The machine has one level, set from memory and free space on the volumes holding
the Stim home, storage directory, build worker root or Metro cache. Registering
a project adds no volume. Low space on another disk holding owned simulators
or AVDs triggers no cleanup, but pool limits and idle and dormant rules still apply.

| Level    | When                                                                                                                                                 |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| high     | free disk under `disk.minFreeGb` (default 10% of volume, clamped to 40-100 GB), a macOS memory warning for 10 minutes, or under 10% of RAM available |
| critical | free disk under `disk.criticalFreeGb` (default 3% of volume, clamped to 15-30 GB) or `disk.hardFloorGb`, or critical memory on macOS                 |
| refuse   | free disk under `disk.hardFloorGb` (5 GB) on the workspace or Stim home volume on recheck                                                            |

Above normal, cleanup works down a ladder, cheapest to rebuild first, on the
short volume only, and stops once the level is normal. High cleanup also runs
above `disk.minFreeGb` when a volume fills fast, and before a native build that may not
fit. Memory pressure alone shuts down booted parked simulators, runs the idle
stage and stops daemons. At
refuse, `start`, `ios` and `android` fail with
`STIM_LOW_DISK`. The `Largest uses` list shows measured paths only on volumes
below the hard floor, including up to 12 registered projects and worktrees.
Free space on those volumes, then retry. The list does not say what is safe
to delete. `stim gc --dry-run` shows what `stim gc` would delete; an agent
shows you that list and runs `stim gc` only after you agree.

Local native compiles also check build headroom after reclaiming. If the build
volume has less than 60% of the estimated writes free, Stim refuses with
`STIM_BUILD_HEADROOM`. Free space on that volume, then retry. Smaller shortfalls
warn without stopping the build.

## Deletion rules

Caps are checked hourly, finished worktrees every 15 minutes, and unused things
daily. High and critical add to the rows above them.

| Phase                 | Stops                                                                                                                                                                                                               | Deletes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Idle                  | the dev server and workspace services, data kept; owned simulators and emulators shut down. With a device on another Mac, after `maintenance.idleStopHours` (6) instead                                             | nothing; under disk pressure, its build outputs on the short volume, an Exact or tagged Cargo `target/` included, and the app's Metro cache                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Dormant               |                                                                                                                                                                                                                     | build outputs, any root Cargo `target/` included; owned simulators and emulators; a linked worktree's `node_modules` and Pods holding 256 MB of their own. Logs are archived                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Main checkout, 7 days |                                                                                                                                                                                                                     | its `node_modules` and Pods (`idle.sourceDormantDays`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Finished              | its dev server, devices and services                                                                                                                                                                                | the worktree, and its branch when Stim created it and it has no unique commits, after archiving uncommitted changes for up to 30 days. One kept for its changes loses its owned devices                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Any time              | idle Gradle and Kotlin daemons; a restart of an unused Watchman over 2 GiB (1 GiB under memory pressure); a parked simulator left booted for 15 minutes; an idle workspace's booted device, when a run needs a slot | over a cap: build outputs (20 GB), the build (10) and Metro (5) caches, stale Cargo `target/` profiles, then other profiles' incremental data, of an idle target (25), parked devices (3 per platform). Unused for `maintenance.olderThanDays` (3): build outputs, cache entries, parked devices. Also unpinned Gradle versions (all at critical), `TMPDIR` leftovers, your own `TMPDIR` and `/tmp` entries untouched for `maintenance.olderThanDays` (1 day at critical) that no process uses, Jest's cache, Xcode's parallel-testing simulator clones and the DerivedData of removed projects while no Xcode build or test runs (an open Xcode app does not count), unused iOS simulator runtimes (never one simctl does not mark deletable, one used in the last 7 days, one of the active Xcode's major version, the only one, the newest when none is used, or one `ios.runtime` pins), what removed projects left behind, logs at 8 MiB (one over 16 MiB is cut to its newest 8 MiB), recordings past the newest 15 minutes per device or 1 GiB per home, oldest first, and archives past `archive.*` |
| High                  | workspaces idle 2 minutes, under memory pressure; booted parked simulators                                                                                                                                          | parked devices, oldest first; shared caches to half their caps; stale Cargo profiles and incremental data; build outputs of stopped workspaces and idle linked worktree `target/` / `.build/` (2 hours); owned devices of workspaces idle 10 minutes; the user data of owned emulators not booted for `maintenance.olderThanDays`; Xcode DerivedData unused for 2 hours; unused simulator runtimes and Android system images older than 3 days; if still short, unused toolchains, external tool caches, and large idle dependency trees (linked: 2 days / `idle.dormantDays`; main: 5 days)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Critical              | running workspaces idle at most 15 minutes                                                                                                                                                                          | every parked device; shared caches and the fingerprint index, except entries in use; build outputs of stopped workspaces and idle linked worktrees (2 minutes); owned devices of workspaces idle 2 minutes; DerivedData unused for 2 minutes; unused simulator runtimes and Android system images older than 1 day; recordings, archived logs and archived agent actions. If still short: external tool caches and large idle dependency trees (linked: 2 minutes; main: 1 day)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| A Mac hosting others  | a hosted session without its client for 6 hours; idle Gradle daemons at low memory                                                                                                                                  | a stopped session's home after an hour; parked hosted devices; shared checkout areas when the client removes the checkout or after `server.workerAreaMaxAgeDays` (7) idle days, or sooner when disk space runs low                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

Build outputs include, besides Android's `android/app/build` and Gradle and
CMake folders, a Gradle module's `build/` and `.cxx` (such as React Native's
`ReactAndroid`), Xcode DerivedData in the `build/` folder beside an Xcode
project, and a Next.js `.next`, which stays while a process works in its app.
Each goes only when git ignores every file in it.

To add the folders your own scripts build into, list them in the `.stim.json` at
the root of the main checkout:

```json
{ "worktree": { "outputs": ["dist/native", "tools/generated"] } }
```

Every worktree of the repository uses that list, also one created before it. Stim
deletes a listed folder with the other build outputs of an idle checkout. It
keeps the folder when git tracks a file in it or doesn't ignore one, when it lies
outside the checkout, when a part of its path is a link, or while a process works
in the checkout. It also refuses a folder that is, holds or lies inside a
`node_modules`, a `Pods`, a Cargo `target/` or another git checkout.
`stim gc --dry-run` shows the reason. Ignored files you don't list,
such as `.env`, stay.

Only reported, by `stim gc --dry-run`: Exact's cache and Xcode device
support.

On a short volume, stopped workspaces and linked worktrees keep build outputs
for 2 idle hours at high pressure or 2 minutes at critical. An explicit
`stim gc --pressure high` can clear stopped workspace outputs after 2 minutes.
A linked worktree's marked Cargo `target/` and `apps/*/.build` beside
`Package.swift` still get 2 hours at high. That includes recent dependencies and
cross-compiled profiles. The grace period for removing the worktree still
applies. A device or app running on another machine doesn't keep these folders.
The critical sweep skips outputs it hasn't marked.

A clean SwiftPM clone under an ignored `.build/checkouts/` can go with a
finished worktree when its detached HEAD matches SwiftPM's recorded revision.
Other nested repositories still block removal. A T3 delegated task stops
counting as active once T3 records all its runs as finished.

If the disk is still critical after the other rungs, the ladder can also
remove an idle linked worktree's `node_modules` or `ios/Pods`, taking dormant
worktrees first and then worktrees idle for 2 minutes. The tree needs a safe
dependency mark, which the rung refreshes when it runs, and a measured private size above `disk.criticalDependencyMinGb`
(1 GiB). It takes the largest first in each tier and stops once no volume is
critical. If the volume is still critical after that, it takes the same
large trees from main checkouts idle for 2 minutes, unless
`idle.sourceDormantDays` is `0`. High pressure never runs this rung. Freed
bytes reflect the volume's gain. Clones of the
main checkout stay when their private size is at or below the cutoff. Setting
`idle.dormantDays` to `0` turns off rung 10 entirely (every tier, including
`stim gc --pressure critical`).

**Never touched:**

- Tracked files, untracked files git does not ignore, and unpushed commits.
- Anything building, driven by an agent, leased, shared or hosted, except that
  a workspace with a device on another Mac still stops when idle and still
  loses build outputs.
- A workspace pinned with `maintenance.keep`.
- A worktree locked with `git worktree lock`, its dependencies and its build
  outputs.
- Simulators and emulators you created, physical devices, what `pod install`
  writes in `ios/build`, and Xcode DerivedData outside Stim, except its
  compilation cache at critical.
- Checkouts no `stim` command ran in, unless
  [discovery](#which-checkouts-it-maintains) reaches them.

**Exceptions:**

- A finished worktree goes with its uncommitted changes, once archived, and
  with all of its git-ignored files, such as a `.env` created there. Ignored
  files in a worktree are disposable state; keep what matters in the main
  checkout or outside the repository.
- Removing a finished worktree tears down its
  [workspace services](./dev-server-and-logs.md#workspace-services), which
  deletes their data.
- You reinstall the main checkout's dependencies yourself.
- A pinned workspace still has its logs trimmed, its recordings expire, its
  hosted device stopped and its booted device shut down for a waiting run.
- A locked worktree still goes idle and dormant; only the worktree, its
  dependencies and its build outputs stay.
- `daemon.mode off` still stops an idle dev server that `stimd` runs, and its
  devices. In every mode logs rotate, recordings expire, and stim-server on a
  Mac hosting others deletes stopped sessions' homes; it stops abandoned
  sessions only in `on`.

## Settings you might change

| To                                           | Set                                                                                                                 |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| See what it would do, deleting nothing       | `daemon.mode report`                                                                                                |
| Turn automatic cleanup off                   | `daemon.mode off`                                                                                                   |
| Pin one workspace, from inside it            | `maintenance.keep true --scope workspace`                                                                           |
| Stop removing finished worktrees             | `maintenance.removeFinishedWorktrees false`                                                                         |
| Keep a finished worktree that has changes    | `archive.enabled false`                                                                                             |
| Wait longer before idle (60 minutes)         | `idle.minutes 120`                                                                                                  |
| Wait longer before dormant (1 day)           | `idle.dormantDays 3`                                                                                                |
| Never touch the main checkout's dependencies | `idle.sourceDormantDays 0`                                                                                          |
| Clean earlier or later (40, 20 and 5 GB)     | `disk.minFreeGb`, `disk.criticalFreeGb`, `disk.hardFloorGb`                                                         |
| Raise or lower a cap                         | `caches.buildCacheMaxGb`, `caches.ccacheMaxGb`, `maintenance.workspaceOutputsMaxGb`, `maintenance.cargoTargetMaxGb` |

Each is `stim settings set <setting> <value> --scope machine`, except
`maintenance.keep`:

<StimTabs code="stim settings set daemon.mode report --scope machine" />

`git worktree lock` keeps one worktree from removal.
`maintenance.removeIdleWorktrees` (off) also removes clean, pushed, unmerged
worktrees unused for 3 days. `idle.minutes 0` turns the idle and dormant stages off. The rest is in
[All settings](./settings.md#all-settings).

## Which checkouts it maintains

- **Registered**: a checkout where a project command ran, such as
  `worktree warm`, `start`, `ios` or `android`.
- **Named folders**: the recognised projects directly inside each
  `maintenance.managedFolders` folder, and their linked worktrees inside it,
  under the same rules. A plain Node checkout there only has its finished
  linked worktrees removed. Stim 2.0.0 called this setting
  `maintenance.discoverRoots`; a config that still uses that name keeps working.
  Changing the setting stores it under the new name, which an older Stim
  sharing the same Stim home does not read, so update every copy in that home.
- **Automatic discovery** (`maintenance.autoDiscover`, off): also the folders
  next to registered checkouts and the linked worktrees of every known
  repository. The `node_modules` and Pods of every main checkout only automatic
  discovery found stay while the checkout does, unless
  `maintenance.cleanAutoDiscoveredDependencies` is also on; a linked
  worktree's follow `idle.dormantDays`. A linked worktree inside a registered
  checkout's folder, such as `.worktrees/<name>`, or in another tool's folder
  in the home directory, such as `~/.codex/worktrees`, has its regenerable files
  cleaned but is never removed by cleanup. That second case leaves out the
  worktrees of a plain Node repository. A linked worktree outside the home
  directory, on another volume or under the system temporary directory is left
  alone.

A weekly scan of the home folder only reports, whatever `maintenance.autoDiscover`
says: being found by it never brings a checkout under the rules above. `stim doctor --discovered` lists the checkouts no rule
above reaches, with the command that adds their folder to
`maintenance.managedFolders`.

A discovered worktree is removed by the rules of a registered one, and only when nothing runs from it and no agent session is in it.
That includes one another tool keeps inside the repository, such as
`.claude/worktrees`. Its git-ignored files go with it, as for any finished
worktree. One with uncommitted changes goes, after they are archived, only when
its pull request merged. No `git fetch` runs.

To exclude a checkout, run
`stim settings set maintenance.keep true --scope committed` in it, or drop its
folder from the list.

<StimTabs code={`stim settings set maintenance.managedFolders '["~/Developer"]' --scope machine
stim gc --dry-run`} />

## What commands delete

This page leaves out what a command does to its own target:

| Command or action              | Where                                                                         |
| ------------------------------ | ----------------------------------------------------------------------------- |
| `stim stop`                    | [Commands](./commands.md#stop), [web](./web.md#cleanup)                       |
| `stim worktree remove`         | [Remove a worktree](./worktrees.md#remove-a-worktree)                         |
| `stim gc` and its flags        | [Commands](./commands.md#gc)                                                  |
| Reusing a parked device        | [What Stim deletes](./owned-devices.md#what-stim-deletes)                     |
| A device hosted on another Mac | [Hosted parking and restart](./remote-machines.md#hosted-parking-and-restart) |
| `stim-ci run`                  | [What a run deletes](./ci.md#what-a-run-deletes)                              |

## See what it did

`stim logs --source gc` lists what `stim gc` and the maintenance passes
removed; the pressure ladder logs what it did to `daemon.ndjson` in the
Stim home, and build output deletions that freed nothing and planned
actions that measured nothing to `daemon-recent.ndjson`.
Sizes there are file sizes: a clone counts in full, and build outputs that
agents rebuild count again on each pass, so they add up to more than the
disk gained. Each ladder pass writes a `pressure_pass` record with the free
bytes of each volume at its start and end, and `stim gc` prints the same
measurement after it acts. That change includes every other program writing
to the disk meanwhile, so it can be lower than what Stim removed, or negative.
`stim status` shows
the level and each workspace's stage.

<PromptBox title="Explain cleanup on this machine">
{`Read stim guide cleanup, then run stim gc --dry-run and stim worktree list --all. Explain what Stim would delete or stop on this machine and why. Do not run stim gc without asking me.`}
</PromptBox>
