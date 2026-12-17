# LLP 0013: Owned devices, pools, and leases

**Type:** Decision
**Status:** Active
**Systems:** Devices, Cleanup, Claims
**Author:** Codex
**Date:** 2026-11-12
**Related:** LLP 0002, LLP 0007, LLP 0010, LLP 0014

## Prove ownership in this Stim home

Stim can create, boot, shut down, or delete only devices it created. Owned iOS
simulators are named `stim-<label> (<model> <runtime>)`; owned Android AVDs
remain `stim-<label>`. Both are recorded with `owned: true`, and every device
Stim creates is also listed in the locked `$STIM_HOME/created-devices.json`
ledger. A scoped home owns only devices in its ledger. The default home can
also use pre-ledger pool records and project records with `owned: true`.
An ownership check requires the `stim-` prefix and the home record. A name or
AVD `config.ini` never proves ownership on its own because homes share those conventions,
and a home cannot enumerate other homes; the machine list of homes
(`~/.stim/machine/homes`) lets an unscoped `gc` report them, never own their
devices or tear them down. The ownership re-check
before boot and teardown applies that rule, and `gc` only lists other `stim-*`
devices with a manual delete command. Never do any of those actions to a
user-created emulator or simulator. Keep a device record
when teardown fails so `gc` can find the device later. Android records the AVD
name before creation so an interruption leaves a record for recovery. A verified
creation failure rolls back the new ledger entry and the workspace's own setup
reservation if the storage is still available, has no AVD data or registration
for that name, and the creation process cannot still write it.

Scratch homes and the main home use the same naming convention. Name-based ownership previously let a main-home GC delete devices that agents still owned. The per-home record lets cleanup distinguish those devices even when their names look identical. [Cross-home deletion fix](https://github.com/appandflow/stim/pull/1395), [Ownership recheck](https://github.com/appandflow/stim/pull/4693).

## Park to reuse the installed app

Stim parks an eligible owned simulator or emulator it no longer needs instead
of deleting it, up to a per-platform configured maximum, and adopts a compatible
parked one before creating. While the disk pressure level is critical it
deletes instead of parking. Owned devices are disposable: the stim-daemon's
dormant stage and pressure ladder, automatic maintenance and `gc`
delete the owned devices of an idle workspace (one with no activity for
`idle.dormantDays`, 1 by default, at every level), never of one that is in use,
leased, driven, locked or pinned by `maintenance.keep`. Local parking keeps the
device's apps and data. The pool record names the installed app and cache key.
Parked devices stay Stim-owned. Local adoption removes other third-party apps
except iOS XCUITest runners (`*.xctrunner`), clears the adopting app's data
before launch, and skips the install only after verifying the installed bytes. On Android that proof is the installed
APK's size and the SHA-256 of its tail, from the v2 or v3 signing block through the end of the file,
matching the values recorded after one `apksigner verify` of the local APK; an APK without a recorded
tail, or a device that cannot answer that probe, compares the SHA-256 of the whole APK. Android adoption
matches the system image and recorded AVD creation settings and keeps the AVD
name. When an adopted emulator lacks room on `/data` for the install, trim app
caches, then wipe its user data through centralized teardown. Delete parked
devices only by eviction, adoption-time reconciliation of a listed unavailable
simulator, `stim gc` at high or critical, the stim-daemon's pressure ladder at
high or critical disk pressure, or automatic maintenance's age sweep after
`maintenance.olderThanDays`; no CLI path erases one and keeps it parked. Every
route uses centralized teardown and ownership revalidation. `gc` deletes parked
hosted devices through their owning session home.

The local pool avoids booting a new device and reinstalling a cache-hit build
for every worktree. Local adoption resets privacy grants and the keychain at iOS boot, then
terminates the retained app before clearing its data so it cannot recreate
the old state. Keeping Xcode's runners saves reinstalling test tooling.
A byte check is the condition for skipping install.
[Pool design](../docs/specs/2026-09-02-simulator-pool-design.md),
[First pooled adoption](https://github.com/appandflow/stim/pull/286),
[Clean app state](https://github.com/appandflow/stim/pull/4584).

[LLP 0010](./0010-hosted-devices.decision.md#resume-the-recorded-session)
describes hosted parking and adoption.

## A build destination the build creates

An offloaded iOS simulator build names a simulator as its `xcodebuild`
destination. The worker uses an available iPhone simulator on the client's
runtime, other than one an offloaded build created (`stim-build-*` or
`stim-exact-*`), exactly as before. The probe simulator a plugin's
build asks for is `stim-build-<project id>-<job>`, under the prefix every
released Stim already excludes, so a job on another engine does not take it
and the name keeps its prefix when a long id is trimmed to fit. Exact's is
`stim-build-exact-<job>` since Exact builds through its plugin
([#6738](https://github.com/appandflow/stim/issues/6738)); `stim-exact-*`
stays excluded for the simulators an older Stim left. The plugin probe label is a choice of the pull request for
[#6741](https://github.com/appandflow/stim/issues/6741). When the runtime is installed and has no
such simulator, the build creates one, `stim-build-<job> (<model> <runtime>)`,
in the job's own Stim home, where the created-devices ledger records it. It is
never booted, so it takes no device slot and stays outside the pool and the
`concurrency.maxDevices` count. Teardown deletes it when the build ends, and
the job's cancel path deletes it at once; when `simctl create` returns after
the cancel, the job deletes that simulator before it reports. A `simctl create`
the cancel interrupts can leave a simulator no ledger records (#5819). Each build first deletes, through teardown,
any simulator its home's ledger still lists from a stopped or killed earlier
build, and forgets an entry whose simulator a complete `simctl` listing no
longer shows, so an interrupted teardown does not keep the area pinned. A
failed creation refuses the build with the `simctl` error, and the client falls
back to a local build as for any other offload failure. A worker's
offer lists every installed iOS runtime that supports an iPhone, so a worker
with the runtime and no simulator offers iOS builds.

The job's home is the only Stim home a build can record into, and a build area
whose home ledger lists a device is never evicted (LLP 0009), so a destination
kept across builds would pin its area. `simctl create` of a simulator that is
never booted costs well under a second. Two builds that run at once in different
areas each create and delete their own, and the per-home ledger lock covers each
record; one area runs one build at a time. Skipping other builds' simulators
keeps one build from compiling for a simulator another build deletes. The
per-job lifetime, the naming and that skip rule were chosen by the implementer
of #5803, not by the maintainer.
Maintainer decision: "why do we require a sim, cant stim just create automatically", 2026-11-16.
[Issue](https://github.com/appandflow/stim/issues/5803).

## Revive an installed app

For a recorded Release React Native or native-process launch, `stim revive`
boots the same owned local device through normal admission and opens the app
already installed there. This lets a workspace resume after idle cleanup
removes its build outputs without reinstalling or starting Metro for that app.
Revive checks that the same simulator or AVD is still owned; a missing device
does not trigger creation or adoption. If the app is missing, revive names
the platform launch command with the recorded slot.
Maintainer decision: "`stim revive` should relaunch the recorded installed app for Release React Native and native Android without rebuilding. If the app is gone, refuse with the platform launch command as the remedy.", 2026-11-13.
[Issue comment](https://github.com/appandflow/stim/issues/5486#issuecomment-6864811222),
[revive](../packages/stim-cli/src/commands/revive.ts).

## Unused runtimes and unavailable simulators

Unused simulator runtimes are the exception to per-home device ownership.
`gc` and automatic maintenance can remove an eligible image at every pressure
level with `xcrun simctl runtime delete <identifier>`. Removing an unused
runtime frees shared disk, so the check considers every simulator on the
machine. [LLP 0002](./0002-cleanup-never-deletes.decision.md#runtimes-the-one-exception-to-ownership)
defines the full deletion criteria.

An owned simulator whose runtime is gone and that no registered workspace
records is deleted through centralized teardown. Stim leaves user-created
unavailable simulators alone and never runs `simctl delete unavailable`.

## Xcode test clones

The simulators in simctl's `testing` device set
(`~/Library/Developer/XCTestDevices`) are clones Xcode makes for parallel
testing. Xcode owns them, not Stim, and a clone an interrupted run leaves
behind holds about 4 GB until a person deletes it. Ladder rung 6, in the age
sweep and under disk pressure, deletes a clone that is shut down and whose
`device.plist` is unmodified for `maintenance.olderThanDays`, with `xcrun
simctl --set testing delete <udid>` through `teardown.ts`. It deletes none
while an Xcode build or test runs (LLP 0003; the Xcode app being open does not
count), lists the set again before each deletion, and does nothing in a scoped home. A
folder in the set that simctl does not list is left alone.

`device.plist` is the use signal because simctl rewrites it on every boot and
shutdown. A clone's `data/` folder changes whenever the set is listed, and
simctl records no `lastBootedAt` for clones.

Maintainer decision: "Start work on all those, as well as any bugs that causes
disk space that should be reclaimable", 2026-12-17, on #7446. It approves the
work; the age setting and the per-clone delete were chosen by the implementer
of #7446. Which processes hold the deletion follows the maintainer decision in
LLP 0003.

## Wipe owned emulators unused for days

At high or critical disk pressure, rung 4 of the pressure ladder, after the
dormant stage, wipes the user data of each owned workspace AVD whose emulator
has not booted for `maintenance.olderThanDays` (3 by default), oldest boot
first, on a volume under pressure. The last boot is the modification time of
the AVD's `hardware-qemu.ini`, which the emulator rewrites on every boot. The
wipe goes through centralized teardown under the workspace's native-run claim
and removes `userdata-qemu.img*`, `encryptionkey.img*`, `cache.img*` and
`snapshots/`; the AVD stays registered and assigned, so the next `stim android`
cold boots it and installs the app again. An AVD whose emulator runs, one booted
in the tick's device reading, one of a workspace pinned by `maintenance.keep` or
whose settings cannot be read, parked devices, and user AVDs are left alone.
`maintenance.olderThanDays` 0 and `idle.dormantDays` 0 turn it off, and a
predictive pass never runs it, as with the rest of rung 4.

Reason: the dormant stage reads the workspace's activity, and keeps a
workspace whose activity is unknown or recent, so an AVD of a workspace used
only for iOS, or of one with no recorded activity, kept gigabytes of emulator
data indefinitely. The AVD's own last boot says when that data was last used. A wipe frees
almost all of an AVD and keeps its definition, so nothing about the
workspace's device assignment changes.

Maintainer decision: "Start work on all those, as well as any bugs that causes disk space that should be reclaimable", 2026-12-17, quoted on [#7468](https://github.com/appandflow/stim/issues/7468).
The decision approves reclaiming this data; reusing `maintenance.olderThanDays`
as the threshold, wiping instead of deleting, and running it in rung 4 at
high were chosen by the implementer of #7468, not the maintainer.

## Booted grace and deferred shutdown

Park keeps a simulator that is booted when it parks it booted for
`pool.bootedGraceMinutes`, only while memory pressure is normal and a device slot
is free, and records `bootedUntil`; adoption of it still resets and verifies as
above, without the boot. The stim-daemon shuts a booted parked simulator down
through teardown at expiry, under memory pressure before any workspace's device,
and before it reclaims a workspace's device for a waiting run.
`stop` applies the same gates to the workspace's owned iOS simulator: it ends
the app and the agent-device sessions, leaves the simulator booted and assigned
to the workspace, and records a deferred shutdown in the workspace state with the
expiry. A later `ios` run uses the booted simulator and forgets the record; a
later `worktree remove` parks it booted. The stim-daemon shuts a deferred
simulator down through teardown at expiry or under memory pressure, under the
workspace's native-run lock, unless the workspace serves again. A stopped
workspace holding one is outside the idle stage until the expiry. Android
emulators are shut down by `stop`.

Keeping an already booted simulator can save a restart when memory and device capacity permit. The temporary grace yields that capacity to active work before reclaiming an active workspace’s device. [Booted pool grace](https://github.com/appandflow/stim/pull/5159).

## One Android boot wait

A new AVD and an existing owned emulator get the same first boot wait: 240
seconds, 20 minutes on Windows. When that wait expires under warning or
critical macOS memory pressure and the emulator process this run started is
still alive, Stim waits once more, up to 240 seconds, on the same serial.

A new AVD cold boots without a snapshot, so it needs at least the time an
existing one gets. Nothing retries a boot timeout, so a shorter wait only
failed slow but healthy first boots: under CPU load with normal memory
pressure, a new AVD that completed its boot in 141 seconds failed a 120 second wait.
Maintainer decision: "Weird why we have longer time for existing one? The opposite makes more sense, lets just give both 240s", 2026-12-08.
[Issue comment](https://github.com/appandflow/stim/issues/7102#issuecomment-7531688647),
[boot wait](../packages/stim-cli/src/engine/device-android.ts).

## Chrome profile and process ownership

`stim web` launches the installed Chrome only with a profile Stim created under
`$STIM_HOME/workspaces/<id>/web/`, listed under `web` in the created-devices
ledger, and never attaches to a browser it did not start. The command starts
Chrome through `spawnOwned`, which gives Chrome an ownership claim of its own,
and stimd holds its DevTools session. Teardown goes through
`devices/teardown.ts`, signals Chrome (or the browser supervisor an older Stim
started) only after verifying the recorded identity, removes Chrome's `Singleton*` lock files only once Chrome
is gone, and deletes a profile only when the ledger lists it.

A separate ledger-owned profile lets Stim verify what it can stop or delete without touching someone’s browser or another workspace’s data. [Browser ledger](https://github.com/appandflow/stim/pull/1496), [Browser observation in stimd](https://github.com/appandflow/stim/pull/5386).

## Agents drive the owned page through agent-device

`stim agent-device` drives the owned Chrome page with agent-device's web
support, the same command set as an owned simulator or emulator. It runs only
while the web record names a live Chrome and page, and only through that
Chrome's browser WebSocket endpoint: before each command Stim reads the
endpoint from the recorded DevTools port, checks over it that the browser
process is the recorded Chrome and that the page is its only tab, and sets
`AGENT_BROWSER_CDP` to that endpoint. The endpoint carries an id Chrome picks
at launch, so a browser that later takes the port, another workspace's
included, never answers it, and agent-browser refuses to connect rather than
launch a browser of its own. agent-device runs in the workspace's own web
state directory, `agent-device.noindex/web`, with the caller's other
`AGENT_BROWSER_*` variables removed. agent-device's browser backend reads the
endpoint from its daemon's environment when the daemon starts, so Stim
restarts a daemon started for another endpoint. It refuses `--state-dir`,
`--daemon-base-url` and `--config`, and passes a config of its own, so neither
a flag nor the user's agent-device config picks a daemon it did not bind. The
default session name carries the workspace id, because agent-device claims a
named web session for the whole machine. Without `--platform`, an iOS or
Android device in the slot stays the target, as before web support. Workspace
removal stops that daemon with the others. `stim agent-device web setup`
installs agent-device's browser backend, about 500 MB, into that directory
once per workspace. agent-device's setup needs Node 24, so on an older Node
Stim prints the setup command to run with Node 24, passing the directory with
`--state-dir`, instead of running it.

Maintainer decision: "A", 2026-12-08, choosing: Route `stim agent-device` to the web target, using agent-device's web support, so iOS, Android and web share one command set.

Maintainer decision: "Native first (Recommended)", 2026-12-08, choosing: Without `--platform`, an iOS or Android device in the slot stays the `stim agent-device` target; the owned page is the default only when the workspace has no iOS or Android device.

Maintainer decision: "Accept, file upstream (Recommended)", 2026-12-08, choosing: Ship the per-workspace web backend, about 500 MB, as is, and ask agent-device upstream for an attach-only web setup that skips the Chrome for Testing download.

Maintainer decision: "Print the command (Recommended)", 2026-12-08, choosing: On Node below 24, `stim agent-device web setup` prints the setup command to run with Node 24, written to work on Windows too, instead of running it.

One command set lets an agent verify web, iOS and Android work the same way, instead of scripting DevTools calls. [Web target for agent-device](https://github.com/appandflow/stim/issues/7080).

## Physical devices are leased

A physical device reached through `android --device` or `ios --device` is
used but not owned. Hardware cannot be created or booted, so those paths
install, launch, and read what logs they can, and nothing more. The only
state a physical device leaves is its lease: the file under
`$STIM_HOME/device-locks/` and the holder's token in that workspace's
`state.json`, plus, for Android, the serial and Metro port of the `adb reverse`
the run added, recorded in that `state.json` so `stop` and `worktree remove`
remove the reverses that point at that Metro port or at a port the workspace
reversed with `ports reverse`, and nothing else on the phone. For live view and control of a leased Android phone, stim-server pushes the
scrcpy server jar to `/data/local/tmp`, runs it with `app_process` over an
`adb forward`, and removes the jar and the forward when the stream stops; it
changes no setting. A serial or UDID never enters the project registry, and
`devices/teardown.ts` never sees a physical device. `stop` and `worktree remove`
release the workspace's leases; `gc` deletes only expired lease
files.

A lease serializes Stim use of a device that belongs to a person. Scoped reverse-port cleanup leaves other apps and other tools’ device state alone. [Lease design](../docs/specs/2026-09-02-device-lease-design.md).

## Code

- [Ownership checks](../packages/stim-cli/src/devices/device-ownership.ts), [centralized teardown](../packages/stim-cli/src/devices/teardown.ts), and [pool](../packages/stim-cli/src/devices/sim-pool.ts).
- [Leases](../packages/stim-cli/src/engine/device-lease.ts) and [Android reverse ports](../packages/stim-cli/src/devices/android.ts).
