import { WATCHMAN_NESTED_WORKTREES } from '../diagnostics/doctor-watchman.ts';
import type { GuideTopic } from './types.ts';

const cleanup: GuideTopic = {
  summary: 'Where simulators come from, and how they get reclaimed',
  preamble: () => `WORKTREE LIST

stim worktree list shows linked worktrees, real and apparent sizes, idle age,
old/large marks and cleanup verdicts. --all uses saved maintenance observations
across repositories. Both only report and never delete. --json prints one payload
(guide facts payloads). It prints saved sizes, then measures missing or stale
ones; --refresh measures them first. The summary counts stale sizes and the
oldest one's age. node_modules and Pods sizes last until
their install or clone group changes (a day at most); the rest is walked
hourly or once target/ or .build changes, a worktree with a local .pnpm-store
or linked ios whole.
stim doctor notes the same summary from saved data only.
Real size sums the parts' private bytes; apparent size is allocated bytes.
A partial walk prints "at least", as do totals with it. Neither includes Stim
workspace data outside the checkout.

DEVICE SLOTS

Cleanup enumerates every slot. stop --slot <name> keeps the shared server and
other slots; plain stop and worktree remove handle the whole workspace.
An upgrade retains existing device assignments as the default slot. Do not
wipe state to upgrade: it records ownership needed for safe teardown. Use the
same slot-aware CLI for all commands while named assignments exist; older
versions cannot reliably manage their assignments.

ARCHIVE

Worktree removal and gc dead-project pruning keep history under
$STIM_HOME/archive by default. See stim guide cleanup archive.

MAINTENANCE

Automatic maintenance follows daemon.mode (guide settings): on (the default)
runs the disk actions below through gc's own removal code and logs each one;
report measures, plans and logs, and never deletes anything; off disables it,
the dormant stage and the pressure ladder; stimd still idle-stops a dev server
it runs and the idle devices of its workspace. It is off in CI
unless STIM_DAEMON is set, so a CI run never deletes on its own. A scoped
STIM_HOME home runs it without the machine-wide steps.
The stim-daemon runs a pass in its own process on each tick when a check is
due: a disk and memory reading for status (every minute, 5 when quiet), hosted idle stops
(every 5 minutes), sizes (hourly; under-cap reuse 6h), finished worktrees (every 15
minutes) and the age sweep (daily); the daemon also rescans the home folder for
checkouts after the pass, weekly and also at low disk (DISCOVERED CHECKOUTS). The reading plans nothing, the idle check
plans only idle stops, and the cap trims follow the size, worktree and sweep
checks. Pressure itself is the daemon's: each tick
classifies the machine normal, high or critical and runs the pressure ladder
above normal (stim guide lifecycle budget). While no daemon holds the home
(when it cannot start), stim doctor runs the same
maintenance pass in its own process, and start, ios and android run it, the
idle stage for owned devices whose workspace has no running dev server, and the
pressure ladder from rung 2 before they build; no other command starts one, and
with daemon.mode off none runs. gc --dry-run prints what an acting gc would
delete at the measured level from the cached report stimd keeps (--refresh
measures again), or at the --pressure level from a scan in its own process.
Normal volumes run high cleanup toward disk.minFreeGb plus
5-minute fill rate × (first measured reclaim time + next tick). Status prints rates; doctor flags an uncleared target after an hour. Trash estimates never
train it; pressure/refusals stay unchanged.
Size, idle, worktree and sweep checks wait while the one-minute load is above 4
per core and every volume's disk level is normal, for 3 hours at most; at high or
critical load defers none of them. Measured directories are workspace build outputs and Stim's
shared native, Metro, ccache, Swift compilation and registered caches. The size
check also records the disk of each owned and parked simulator and emulator
(category owned-devices); status prints the total as "owned devices".
Pressure checks read free disk on the Stim home, projects and worker root
volumes. On macOS the memory signal is the sysctl pressure level, with no
signal if sysctl fails. Other platforms use os.freemem(); macOS never falls
back to it. Idle devices and dev servers of a workspace with no hosted device
are the daemon's activity pass (guide metro), and memory pressure its ladder,
not a maintenance check; the idle check stops only a workspace whose device is
hosted on a remote Mac (IDLE STOP). While the level is warning or critical, the
check also names abnormally large processes (guide lifecycle simslim) in
status's maintenance block and the cleanup log.

IDLE STOP: the idle check, while daemon.mode is on, stops a workspace whose
device is hosted on a remote Mac once it has had no real activity for
maintenance.idleStopHours (default 6; 0 never; machine or project
layers; STIM_MAINTENANCE_IDLE_STOP_HOURS overrides; fractions work); gc neither
runs nor lists these stops. Every other workspace follows
the daemon's idle stage at idle.minutes (guide metro) instead. Six hours
outlasts a lunch break, a meeting or an agent's pause between tasks, and still
frees the memory overnight. Real activity is the newest of: a Stim command in
the workspace (start, ios, android, macos, web, reload, revive, logs, worktree warm),
the end of its last native build, the start, progress or end of a Metro
bundle or manifest request, or an HMR update, in metro.ndjson, an agent-device command in the workspace's
agent-device sessions, input stim-server forwarded to its device, and
recent keyboard or mouse input while its simulator or emulator window is
frontmost (guide metro).
Device and system log lines, in-app console logs, dev server output,
collector writes and maintenance's own records never count, and an app that
only stays connected does not either. The stop is stim stop's: the dev
server stops, the owned devices shut down through centralized teardown
(never deleted), and the port is released; device leases stay. A build, a
held native-run or metro-start lock, a build lock or slot, a running macOS
app, a remote (EAS) session, an unexpired device lease, a managed tunnel
or remote lock, a running owned Chrome, a live web share (guide share), a
device driver other than agent-device, a live agent-device claim, lease or runner whose last command cannot be dated (one dated and older than 10 minutes under pressure, or the idle threshold otherwise, does not keep it; a runner lease with no runnerLogPath or no events.ndjson cannot be dated, and the keep reason says so),
device activity, an emulator list or an emulator's AVD name that cannot be read keeps
the workspace;
the check decides again under the native-run and metro-start locks. Each stop
is a gc_item record naming the idle time, each workspace kept past
the window a maintenance_skip line with the reason. The port is released, so
status shows the workspace idle as after stim stop, and the supervisor_stopped
line in metro.ndjson names the idle time and the requester, automatic
maintenance. The next start, ios or android starts it
again. An owned emulator the activity check missed keeps the workspace while
adb lists it, and so does any emulator adb lists without an AVD name, such as
a stale offline entry that adb kill-server clears. A workspace whose iOS, Android or macOS device is hosted on a remote Mac is
stopped the same way once the host confirms the session is ready; stim stop's
hosted path ends the session and the host parks or tears down the device. A host
that does not answer, a session it cannot confirm (unknown, as after a worker
crash) and a placement that cannot be read keep the workspace, and a live view of
the hosted device is not seen here. On the host, stim-server stops a ready session
whose client has had no connection, live stream or Metro link and sent no
agent-device request for the host's own machine maintenance.idleStopHours (default 6; 0
never; STIM_MAINTENANCE_IDLE_STOP_HOURS overrides), only while its daemon.mode is on;
a project value or maintenance.keep on the client does not reach it. Server downtime is not
counted. It uses the stop a person uses, never touches a session whose journal state is
preparing, stopping or unknown, or one with a native operation or a claim it cannot prove free
(a session a crashed server left ready counts once its claim is proven free),
and writes the reason to the server log and the session's idleStop journal field.
The count is per client, not per session. A dev server that may still run after its supervisor
exited is kept until stim stop ends it. So is a dev server whose HMR updates Stim
does not record: Re.Pack, an Expo project before SDK 54, which cannot load Stim's
Metro config adapter, or a dev server an older Stim started, until stim stop and stim start
restart it. A pass the stim-daemon runs can stop any workspace; a pass that
start, ios or android runs never stops the command's own workspace, while
\`gc\`'s ladder can (THE PRESSURE LADDER).
A dev server run through metro.command is kept: Stim sees none of its
bundle or HMR requests. A Metro log that cannot be read, or that rotated
within the window, and agent-device sessions, a state.json or a stim-server
viewer record that cannot be read or verified keep the workspace too. A STIM_HOME-scoped home never
idle-stops, because its devices are machine-wide. maintenance.keep does not keep a workspace from idle
stop, which deletes nothing; set maintenance.idleStopHours 0 at workspace
scope instead.
  stim settings set maintenance.idleStopHours 1 --scope machine

In on mode a pass runs, cheapest to rebuild first:
  1. orphaned workspace directories whose project is gone, and registered
     caches whose directory no longer exists
  2. build outputs of idle workspaces, once the outputs of all workspaces
     together pass maintenance.workspaceOutputsMaxGb and down to 80% of it,
     or unused for maintenance.olderThanDays; the Cargo target/ of an Exact
     app or a Cargo workspace root (CACHEDIR.TAG; untagged beside Cargo.toml:
     trimmed only), in a registered workspace or
     a discovered checkout, over maintenance.cargoTargetMaxGb
     (default 25, 0 no cap; one du walk per target/, at most 6 discovered
     ones per size scan at normal, unlimited at high or critical, least
     recently measured first; each is reached within a few scans; one that
     times out records no size, only its stale profiles are trimmed, and it is
     reported as needing a person). Only directories with Cargo's profile shape
     (.fingerprint, or .cargo-lock and build) are profiles; other directories
     in target/, and a nested
     target/ inside it, are never removed, though they count in its size. A
     target triple directory holding anything besides Cargo's CACHEDIR.TAG and
     .rustc_info.json and its profiles keeps those files and loses only its
     stale profiles: first the profiles and target triples no build wrote in the last
     day (directory times, Cargo's unit stamps and Exact's own
     .exact-sweep.json ledger; reads leave
     no trace on APFS), then, if still over, the incremental/ directory of each
     remaining profile, largest first, until under the cap. At normal the cap
     trims only an idle target/: a process using any path in it, or a build
     holding any of its Cargo locks, keeps it whole until the next pass. The
     disk level of the volume holding a target/
     tightens this: at high and critical every recognised target/, in use or not, loses all
     its stale profiles and all incremental/ data whatever the cap. An explicit stim gc --pressure high|critical applies the level
     to every target/. At high or critical the trim is planned
     from the folders alone, with no size scan, no du and no load gate first: the
     pressure ladder runs it last in rung 3, largest target first (the stim-daemon's at most every 10 minutes at high, or once
     free space is 256 MB under its level before the last trim; the one
     start, ios and android run before they build runs it once and leaves the
     workspace being built alone), and an acting stim gc runs
     it before it measures anything. At normal the cap is planned at the hourly
     size scan, or hourly while load defers it. Target sizes at or under cap
     are reused for 6h; above cap they are fresh. Walks run at low priority,
     one target/ at a time, 120 seconds at most, ended by a handover;
     trim sizes stay fresh. du, lsof and ps run niced. Without Exact's
     ledger, a build that changes nothing leaves no trace in a profile's
     directory times. Each is deleted in place while Stim holds the profile's
     Cargo locks (.cargo-lock, .cargo-build-lock, .cargo-artifact-lock; only
     those that exist), taken without waiting through flock (Perl on macOS and
     Linux; Windows keeps it); a build that starts meanwhile waits, then
     rebuilds. The delete never follows a link, never enters another device
     and leaves lock files and *-keypair.json. A profile whose lock a build
     holds or with no .cargo-lock, and any path a process executes from or
     holds open (one lsof and one ps read; unreadable keeps everything), stay
  3. build-cache and Metro entries, least recently used first, down to
     80% of caches.buildCacheMaxGb or
     caches.metroCacheMaxGb, and entries unused for olderThanDays, Metro
     file maps and Jest's default cache (TMPDIR/jest_<uid>, not on
     Windows) included; a Jest entry goes once its whole config is
     unused, none while Jest runs
  4. the Swift compilation cache, emptied whole once it is over
     caches.swiftCompilationCacheMaxGb (default 0, no cap), whatever the free
     disk, and kept while an iOS build holds its shared
     claim (taken for each xcodebuild run that compiles with it) or that
     claim is unresolved; the emptying holds the exclusive claim
  5. linked worktrees whose branch or pull request finished (gc's finished
     worktree rules and gc.worktreeGraceMinutes; maintenance.removeFinishedWorktrees),
     a dirty finished one after archiving its uncommitted files (ARCHIVED
     CHANGES in stim guide cleanup gc), clean ones with no commits of their
     own (NO COMMITS OF ITS OWN there), and, with
     maintenance.removeIdleWorktrees (off by default), in the age
     sweep clean, pushed ones unused for olderThanDays, git-ignored files
     included; never
     an unfinished dirty one, one with unpushed commits, the source checkout,
     a locked one, or one whose last use is unknown
  6. parked simulators and emulators unused for olderThanDays in the age
     sweep, through centralized teardown with ownership checked again
  7. owned simulators and emulators of a finished worktree that is kept, such
     as a dirty one (not one locked with git worktree lock), once it finished
     and was idle for gc.worktreeGraceMinutes (at least protectRecentHours),
     and not while a web share of it is live (guide share), checked again
     under its native-run claim. Devices are recreated on the next run. A
     workspace without activity for idle.dormantDays (1) is reduced to its
     minimal size instead, by this pass's companion, the dormant stage (stim
     guide lifecycle budget): build outputs, owned devices, logs archived and,
     in a linked worktree, node_modules and ios/Pods.
  8. the age sweep also runs pressure ladder rung 6: idle Gradle and Kotlin
     daemons, an unused watchman over 2 GiB (\`guide cleanup memory\`), unpinned Gradle versions unmodified for
     maintenance.gradleVersionIdleDays, Stim TMPDIR leftovers unmodified for 24
     hours, old temp folder entries (TEMP FOLDERS), the worktree trash, Xcode's
     parallel-testing simulator clones (xcrun simctl --set testing delete
     <udid>) shut down and unused for maintenance.olderThanDays, and Xcode
     DerivedData project folders whose workspace is gone, unused that long;
     under disk pressure, every DerivedData project folder unused for 2 hours
     at high or 2 minutes at critical. Neither while an Xcode build or test
     runs; Xcode being open does not count.
  9. the age sweep also prunes what outlived the thing it describes, by the
     rules gc applies: status cache files (disk-usage, pull-request,
     git-merge) of folders and worktrees that are provably gone, process lock
     directories that hold no claim, expired device lease files, and archives
     past the archive.* retention (guide settings). A lease whose workspace is
     pinned with maintenance.keep or in use stays; so does anything Stim cannot
     show stale, each logged as a kept record with its reason. These steps
     run whatever maintenance.olderThanDays is; maintenance.sweepHours 0 turns
     them off with the rest of the sweep.
  10. unused iOS simulator runtimes, deleted through \`xcrun simctl runtime
     delete <identifier>\` only when simctl marks the image deletable and no
     simulator on the machine, user-created ones included, uses it; the only
     installed runtime is never deleted, and when no runtime is used the
     newest stays. Also kept: a runtime a project's ios.runtime pins, every
     runtime with the major version of the active Xcode's simulator SDK
     (xcrun --sdk iphonesimulator --show-sdk-version), and every runtime
     whose simctl lastUsedAt (or disk image birthtime/mtime when simctl omits
     lastUsedAt) is within the pressure-scaled staleness window: at least 14
     days at normal (or maintenance.olderThanDays when larger), 3 days at high,
     1 day at critical. An image whose age is still unknown on disk stays at
     normal and goes at high or critical. Unused Android system images follow
     the same 14d/3d/1d staleness rule. A runtime
     \`xcrun simctl list runtimes\` shows that is not a registered image, and
     the root-owned dyld caches of runtimes no longer installed, are only
     reported. macOS can keep the files of a deleted runtime, which Stim
     cannot remove: the delete counts as 0 bytes, later passes leave that
     runtime alone, and the report has a line with the size. When the SDK
     version cannot be read, a registered project's path cannot be reached or
     its .stim.json cannot be parsed, no runtime is deleted and the run
     reports why under "Needs a person". Owned simulators whose runtime is
     gone are deleted through teardown only when no registered workspace
     records them; a workspace's own simulator goes only through its dormant
     stage or teardown. A user-created unavailable simulator
     is never touched, and Stim never runs \`simctl delete unavailable\`.
     Nothing runs in a scoped (test) STIM_HOME or when a listing fails.
The age sweep runs every maintenance.sweepHours (24) on a stim-daemon tick, or,
while no daemon holds the home, in stim doctor, start, ios or android; never
at a set hour.
maintenance.olderThanDays (3) is its age for steps 2, 3, 5 and 6; with 0 the
sweep removes nothing in them by age, while step 1, step 7, finished
worktrees and the cap and disk-driven parts of steps 2 and 3 still run.
Kept for
every pass: a workspace that is in use, holds a lock, was used within
maintenance.protectRecentHours, is pinned with maintenance.keep, or is the
workspace of the command that started the pass; cache entries used within
protectRecentHours, named by a project's last builds, a parked device or a
live build lock, or in a Metro store with a running or unverifiable dev
server. Anything the pass cannot verify is kept. A device is deleted only when
its workspace is idle: no dev server, native run, build, lease, managed lock,
driven or busy device, web share (live or stopped for now), and no recorded use within the window. A pass stops a
dev server only by IDLE STOP above and watchman only by step 8; removing a
finished worktree or orphaned directory does tear down that workspace's own
dev server, owned devices and Chrome profile, as gc does. ccache evicts by itself under
caches.ccacheMaxGb.

DISK PRESSURE
  Disk and memory pressure are the stim-daemon's: one level per tick and one
  ladder (stim guide lifecycle budget), not maintenance levels. The ladder
  reuses maintenance's removal code for parked devices, the Swift compilation
  cache and Gradle daemons and versions. No rung deletes a whole worktree.
  Rung 9 removes unused toolchains, cleans other tools' caches (Xcode's
  CompilationCache.noindex included) and removes unused Android system images
  at high (stopping once high clears) and critical, only while the earlier
  rungs left the disk short. Rung 10 can then delete large stale dependency
  trees of idle linked worktrees, then of idle main checkouts at high and
  critical (\`stim guide cleanup gc\`); the rest of
  Xcode DerivedData outside Stim is never deleted. Every command prints stderr lines while the daemon's last tick, at most 10
  minutes old, found the disk critical.

  stim status                     last checks, plan and running pass
  stim status --json              maintenance observations and recent records
  stim logs --source maintenance  this workspace's maintenance records
  stim gc --dry-run               what gc would delete, from the cached report
  stim gc --dry-run --refresh     the same, measured again now
  stim settings set daemon.mode off --scope machine     turn automatic cleanup off
  stim settings set daemon.mode report --scope machine  plan and log, delete nothing

A pass writes to the one machine cleanup log, $STIM_HOME/gc/gc.ndjson (WHAT
WAS CLEARED), with trigger maintenance, runId the pass id and via the command
that started it. A pass that crashes writes maintenance/child.log.
In report mode planned actions (maintenance_action) and explaining skips
(maintenance_skip) are logged only when newly planned; in on mode every action
taken, failed or kept is one gc_item record with its bytes, a skip the planner
explains is a maintenance_skip record, and a maintenance_pass record carries
the bytes freed. maintenance_failure records the failures that are not an
item. Each fact is written once. A workspace's own
maintenance.ndjson, which stim logs --source maintenance reads, also gets
the maintenance_action, maintenance_failure and maintenance_skip records that
name it.
A merged or ended worktree the worktree check keeps, and with
maintenance.removeIdleWorktrees any other linked worktree it keeps, gets a
maintenance_skip line with its path, the reason, and a code (locked, dirty,
unpushed, in-use, submodules, last-use-unknown, recent-activity for the grace
window, and the other worktree skip codes), logged again when the code
changes. stim gc lists every worktree's reason in its worktree section.
An iOS build that fails on a corrupt compilation cache logs the emptying,
or why Stim left the cache alone, with trigger "ios build", in every mode;
see \`stim guide errors STIM_COMPILATION_CACHE_CORRUPT\`.
maintenance.logChecks enables debug observations; default false.
status and doctor report invalid settings and unresolved claims with a removal
command to run only after confirming the holder is gone. Invalid cache caps
fall back to their own defaults; invalid maintenance settings disable passes.
Pin a workspace with \`stim settings set maintenance.keep true\` in its project.
An acting gc runs on stimd's passes thread, which serializes it with the
daemon's own passes; a dry run stays in the calling process.
Each pass keeps a 1 MiB file, maintenance/disk-reserve. When taking the run
claim fails with ENOSPC or EDQUOT, the pass deletes it and retries once; a
Cargo trim or delete, and the dormant step before its workspace claims, delete
it once up front when their volume has less than 64 MiB free; an acting gc
gives it back before its pass. Either starts deleting at zero
free disk as long as an earlier run left the reserve, and writes the reserve
again at its end when there is room.

WHAT WAS CLEARED
Every run that deletes or changes something appends one record per item to
the machine cleanup log, $STIM_HOME/gc/gc.ndjson: an acting gc, at any
level, and each maintenance action taken. Maintenance passes also write their pass summaries,
explaining skips, failures and (with maintenance.logChecks) checks there. The stim-daemon's own pressure ladder logs its
actions to daemon.ndjson instead. Records the removed budget gate wrote keep
trigger budget. A dry run writes nothing, and a
gc run that only kept items writes nothing. Failed and kept items carry their
reason. The file rotates at maintenance.logMaxMb and its old generation is
kept for maintenance.logRetentionDays.
  stim logs --source gc           the retained records, oldest first
  stim logs --source gc --json    one record per line
  stim logs --source gc --errors  only the items that failed
gc works from any directory because the log is machine-wide; it cannot be
combined with other --source values and --source all leaves it out. Fields
(\`guide logs\`, GC LOG): runId, trigger (manual, desktop, maintenance or
budget), options, kind, status (done, kept or failed), label, id, path,
bytes, partial (bytes is a lower bound), detail. Records with event maintenance_pass, maintenance_skip,
maintenance_failure, maintenance_check or maintenance_action carry no status,
kind or label.

CLEANUP AND DISK

worktree remove stops the agent-device daemon when the workspace's
agent-device(.noindex)/daemon.json exists, then removes its state directory with the
workspace. If agent-device is missing or the stop fails, it keeps the directory
and reports the retry command: agent-device daemon stop --state-dir <dir> --clean.
A daemon.json whose process is gone is stale and does not block removal.
gc of a finished worktree does the same.
stop closes owned-device sessions in that directory without deleting it.
See stim guide logs for AGENT_DEVICE_STATE_DIR examples.
Removing a checkout by worktree remove, gc or maintenance asks each worker
to drop its shared build and test area. A refusal or no answer within 5 seconds
never fails removal (\`guide settings\`).

WHAT RECLAIMS AN OWNED DEVICE
  stim worktree remove    parks eligible owned simulators and emulators
                            (\`guide lifecycle pool\`); deletes them when
                            parking is disabled, their setup cannot be
                            verified, or the disk pressure level is
                            critical
  stim gc                 sweeps devices this Stim home created that no project
                            references (\`guide cleanup gc\`) and, at the
                            level it runs, parked devices and the owned devices
                            of idle workspaces (their dormant stage), and runs
                            \`stim worktree remove\` on every clean linked
                            worktree of a registered repository whose branch is
                            merged, or whose pull request was merged or closed,
                            and that shows no activity within
                            gc.worktreeGraceMinutes, and deletes the owned
                            devices of a finished worktree it keeps (dirty,
                            unpushed, locked) when its workspace is idle for
                            that grace, not pinned by maintenance.keep and not
                            shared with a live stim share
  the stim-daemon         shuts down the owned devices of a workspace idle
                            for idle.minutes and deletes them after
                            idle.dormantDays, sooner under pressure
                            (\`guide lifecycle budget\`)
  automatic maintenance   deletes the owned devices of a finished worktree
                            it keeps (MAINTENANCE above)
  stim gc --pressure critical
                            also makes every idle workspace dormant, which
                            deletes its owned devices, and deletes every
                            parked device (\`guide lifecycle pool\`)

At high or critical, \`gc\` also shuts down an unused watchman daemon and idle
Gradle and Kotlin daemons with no local build running. They are shared
helper processes, not devices (\`guide cleanup memory\`).

\`worktree remove\` and \`gc\` are the only two commands that delete;
\`gc\` deletes worktrees only through \`worktree remove\`. \`gc\`
also clears the build outputs of idle workspaces, trims oversized workspace logs
(\`guide cleanup disk\`) and removes orphaned workspace directories, never a
checkout. Device recordings can also go without either: stim-server prunes
them, and turning recording.enabled off deletes them (\`guide cleanup disk\`). \`stim stop\` shuts a device
DOWN (an owned iOS simulator at the end of its booted grace period) and leaves it assigned, which is what makes returning to a branch cost a
boot rather than a create, a provision and a reinstall.

Before shutting down, parking or deleting an owned device, Stim best-effort
closes local agent-device sessions bound to its exact iOS UDID or live Android
serial. An Android session must also name the owned AVD, because the next
emulator on a console port reuses its serial. For an emulator that is already
shut down, Stim closes the sessions that name its AVD on any serial that no
connected device now holds. \`stop\` closes a session only
when agent-device's claim on the device names it and was taken inside this
workspace. It also closes a session claimed from the workspace's git root
itself, such as a worktree root above the app, but only after it has shut that
device down and rechecked that the device is still stopped and that no other
device holds its UDID or serial. Sessions from another workspace or claim,
including sibling directories under the git root, stay open. Stim rechecks
device ownership and uses agent-device's rejecting session target guard;
sessions on other devices stay open. Physical devices are outside
this cleanup. agent-device is optional: a missing binary skips this step, and a
failed or timed-out list/close prints a device line on stderr while teardown
continues. Each cleanup pass allows at most 15 seconds of agent-device calls
per device; the pass \`stop\` makes after shutdown has its own budget.
A daemon agent-device will not replace (daemon-busy: it is starting up or still
has sessions, requests or leases) is not retried. Stim prints one line per
device, naming each busy daemon, even though it lists sessions before and after
shutdown: sessions on the device in them stay open until the daemon is idle or,
if it is yours, stopped with agent-device daemon stop --state-dir <dir>.
A local daemon that cannot use socket transport or a CLI without the target guard
skips cleanup with a warning; no remote daemon is used.

Neither touches $STIM_HOME/stats.json: \`gc\` never reports or trims the run
counters \`stats\` prints, and there is no reset flag. Delete that one file to
start the counters over. A file this version cannot read -- unparseable, or
written by a newer Stim -- costs one dim line on stderr and is otherwise left
alone; only the next \`ios\` or \`android\` run moves an unparseable one aside
to stats.json.corrupt-<unix ms> and starts a new one.`,
  sections: {
    helper: {
      summary: 'Opt-in macOS runaway service helper',
      body: () => `Replace stim with npx stim if it is not installed globally.

stim service install --helper installs or updates the pinned Developer
ID-signed, notarized Stim Host.app in ~/Applications (a download when the
installed version differs), then registers only its root helper. stimd also
installs it at start over an older Stim Host in ~/Applications when
engine.autoUpdate is on or auto (default off, under which stim engine status
names the older Stim Host); the helper then exits so launchd starts the new
binary (a 0.2.0 helper keeps its old one until a reboot). Approve Stim Host in System Settings > General > Login Items & Extensions with
an administrator password. Desktop preferences has the same toggle and a button
opening that pane. stim service status (--json too) reports registered,
requires approval, not registered, unavailable on this OS, Stim Host missing,
Stim Host too old, status timed out or status error; for a missing or too old
Stim Host, run stim service install --helper.
stim service uninstall --helper unregisters only the helper and downloads nothing. Do not combine
--helper with server service options. Linux and Windows refuse these mutations.

The helper has no inbound IPC or configurable thresholds. Once a minute it
matches exact executable paths for PerfPowerServices, mds_stores,
mdworker_shared, photoanalysisd, mediaanalysisd and fseventsd under /System or
/usr/libexec. Above 150% CPU or 2 GiB of RSS or physical footprint for 10
continuous minutes, it rechecks the process identity and sends SIGTERM,
allowing launchd to restart it. It attempts at most one restart per service
per hour, including across helper restarts. It never signals WindowServer,
launchd, coreaudiod, CoreSimulator or any other process.
This explicit opt-in exception does not change owned-device teardown.

Without a healthy helper, stimd requires two consecutive excessive samples.
Status uses these observations for up to 10 minutes. Both suggest
stim service install --helper for automatic restarts. Never run it without
the user's authorization. stimd never kills these processes itself. The helper
runs independently of daemon.mode and STIM_HOME until unregistered.

stim status (--json too) and the daemon log report recent successful restart
signals from /Library/Logs/Stim/helper.ndjson. The root-owned, world-readable
log records samples, attempts and signal results; at 4 MiB it rotates to .1.
A successful signal means a restart was requested, not that launchd's replacement
has been observed. An ad hoc build can compile but cannot register the daemon.
Registration suppresses advice only with a successful heartbeat under 3 minutes
old. Otherwise status reports registered but not running/healthy; inspect
/Library/Logs/Stim/helper.heartbeat and /Library/Logs/Stim/helper.err.
After updating Stim Host, unregister and register the helper again.`,
    },
    archive: {
      summary: 'retained workspace history and explicit archive cleanup',
      body: () => `ARCHIVE
  Worktree removal, including the environment reclaim of a source checkout, and
  gc pruning a registered root that is gone keep
  state, ended agents, the error index, logs, closed recording segments and
  remaining workspace agent-device sessions and journals under $STIM_HOME/archive.
  agent-device 0.22.5 deletes journals on close, including during stim stop.
  Build outputs and open recording segments are deleted with the workspace.
  Archives have no checkout, devices, ports or running processes. A recreated
  path starts fresh; status links its earlier archives with replacedBy.
  Paired clients with read can select archived[].id with archive instead of
  workspace for server log queries and replay.
  archive.detail takes { archive: id } and returns { builds, recordings }:
  live-shaped iOS/Android build history and { platform, slot, spans } for every
  retained recording slot with spans. Missing state gives builds {}; no footage
  gives recordings []. status keeps archive build summaries.
  Older servers refuse archive.detail with unknown-method.
  Archived log subscriptions send retained records, then logs-ended.
  Archived frame subscriptions need at and cannot be physical or go live.
  Replay ranges report recording disabled.
  Reads stay on this machine.
  An updated server is required; older servers refuse with bad-request when
  workspace is omitted. There is no CLI archive log flag.
  archive.enabled defaults true and accepts every settings layer. STIM_HOME
  disables archives unless STIM_ARCHIVE_ENABLED is set. Empty stubs and orphaned
  workspace directories are not archived. A failure prints one stderr line
  beginning "could not archive:" and removal continues with empty stdout.

  Retention runs on every worktree removal, archived or not, once an archive
  exists, and in automatic maintenance's daily age sweep, so archives that
  outlive their limits go without another removal (a worktree archive that a
  claim holds stays). It deletes records past their age or count limit first, then expires
  recordings, retained agent actions and logs by age from removedAt; trims per-workspace
  logs (oldest rotated generations, then build logs, then oldest other files);
  and removes the largest kind of the oldest archive while over total caps.
  Archives with expired artifacts keep their record until the record limit. recording.enabled false at machine scope deletes archived
  recordings on the next retention pass. Sizes are binary GB/MB; 0 keeps none.
  See stim guide settings for the nine archive.* keys and overrides.

  stim gc --dry-run   lists the archives past retention a run would delete
  stim gc             deletes archives past retention at every level; at
                      critical it also deletes the logs, recordings and agent
                      actions of every archive and keeps each archive record
  The CLI cannot delete one archive, or one kind of one archive; Stim Desktop
  can, through stim-server.

  Directories are 0700 and files 0600. No redaction is applied; logs and agent
  actions can contain secrets. Use archive.enabled false for a sensitive repo.
  Archived logs and replay are not exposed through CLI or app readers yet.`,
    },
    gc: {
      summary:
        'what gc and worktree remove delete, keep and refuse: orphans, stale records, locks, leases, EAS sessions',
      body: () => `RUNNING GC
  stim gc                       one maintenance pass now at the level the machine
                                measures; deletes
  stim gc --dry-run             reports what that run would delete; deletes nothing.
                                At normal, with daemon.mode on, it also lists
                                the dev servers and devices the next daemon
                                tick's idle stage would stop (idle past
                                idle.minutes), outputs kept;
                                a cached report misses those idle since it was
                                measured (--refresh)
  stim gc --dry-run --refresh   measures again now in this process instead of
                                answering from the cached report
  stim gc --pressure <level>    runs at normal, high or critical instead of the
                                measured level (add --dry-run to preview it)
  stim gc --json                one payload (\`guide facts gc\`)
  Agents suggest \`stim gc --dry-run\` first and run \`stim gc\` only when the
  user asks to free space. Pass --refresh right after adding or removing
  worktrees or after an acting gc, when the cached report predates the change.

  A dry run answers from the cached report ($STIM_HOME/gc/report-cache.json),
  the one Stim Desktop and automatic maintenance show, and prints when it was
  measured; JSON adds measured {from, at, parts}, each part's time no older
  than its rows. stimd sweeps it again after refreshing gc marks once it is 15
  minutes old and a mark changed, or an hour old, while daemon.mode is on and
  pressure is normal; otherwise it ages, and a report older than an hour says
  so on stderr. With no cached report, with --refresh, or when the machine
  measures another pressure level than the report's, the dry run
  scans in its own process (measured.from scan), names each part on stderr
  as it lands, and caches what it read;
  --pressure scans and leaves the cache as it is. The cached sweep reads
  build-state sizes only from the disk-usage cache, so a stale one is
  unmeasured. An acting \`stim gc\` never reads the cache: it reads every
  candidate fresh before it deletes. The CLI cannot pick one item to delete. Single
  items (one cache, the build outputs of idle workspaces, one archive or one
  part of it, watchman, Gradle daemons, or an unused simulator runtime or
  Android system image) are deleted from Stim Desktop, which
  asks stim-server for them (desktop.gc.item.subscribe on its Unix-socket
  connection); the library API has deleteGarbageItem({ item }) (\`guide api\`).
  Items queue separately after pressure, before the lane.

  Plain output is short, in this order:
    - the level the run used, and one summary line: the file size it removed,
      or would remove, and after acting each volume's measured free disk
    - totals per category, each with its 3 largest items; actions under
      1 MB that remove no worktree fold into one housekeeping line
    - "Needs a person:" lists every failure, every reason the run could not
      decide, and every cache Stim only reports, with its command
    - "Where the disk goes:" lists the largest things Stim measured and can
      reclaim, and other tools' caches it kept, with their size
    - "Full detail, kept entries with their reasons included: <path>", the
      path being $STIM_HOME/gc/last-report.txt, which each run overwrites. It
      holds one line per action: outcome, size, maintenance or rung, kind,
      target and reasons
    - on a dry run, "To delete these, run: stim gc" (plus --pressure <level>
      when you gave one)
    - below disk.minFreeGb, "Not Stim's to delete": other large users
  An acting run appends each item to $STIM_HOME/gc/gc.ndjson (WHAT WAS
  CLEARED).

  What each level deletes. Every level runs the automatic maintenance plan, the
  dormant reduction and the unused-runtime cleanup; a level includes the ones
  below it:
  normal    the automatic maintenance plan, workspaces idle for
            idle.dormantDays (1) reduced to their minimal size, unused iOS
            simulator runtimes, finished linked worktrees past
            gc.worktreeGraceMinutes
  high      plus the pressure ladder at high (\`guide lifecycle budget\`):
            idle stage at 2 minutes (memory pressure), parked devices until
            the level clears, shared caches trimmed to half their caps, owned
            devices of workspaces idle 10 minutes, idle daemons
  critical  plus every parked device, every shared cache Stim registered
            emptied, owned devices of
            workspaces idle 2 minutes,
            every unpinned Gradle version,
            every device recording not being written, archived logs,
            recordings and agent actions, other tools' caches, and large
            dependency trees in idle linked worktrees, then main
            checkouts
  Never: anything building, driven, leased, hosted or pinned by
  maintenance.keep (a hosted device still lets a linked worktree's marked
  target/ and apps/*/.build go); source, tracked or unignored files; uncommitted or
  unpushed work; user-created simulators or emulators; what Stim only reports.

  WHAT gc DELETES, BY CATEGORY (N normal, H high, C critical; a level includes
  the ones below it)
  Workspace build outputs and shared caches over their caps
    maintenance caps, N. Kept: in use, pinned, a running build.
  What the age sweep removes after maintenance.olderThanDays (parked devices,
  outputs, cache entries, Jest's cache, idle worktrees when opted in)
    maintenance sweep, N. Kept: recently used, pinned.
  Unused iOS simulator runtimes (xcrun simctl runtime delete <identifier>)
    maintenance sweep, N. Kept: any simulator on the machine uses it, simctl
    does not mark it deletable, it is the only installed runtime, it is the
    newest when none is used, a project's ios.runtime pins it, it has the
    major version of the active Xcode's simulator SDK, simctl's lastUsedAt (or
    runtime disk image birthtime/mtime when absent) is within 14 days at N
    (or maintenance.olderThanDays when larger), 3 days at H, or 1 day at C, or
    age is unreadable on disk (at N only; H/C take it); an unreadable SDK
    version, an unreachable project path or an unparsable .stim.json (reported
    under "Needs a person"); a scoped STIM_HOME; a failed listing.
  Owned simulators whose runtime is gone
    maintenance sweep, N, through centralized teardown. Kept: not in this
    home's ledger. A user-created unavailable simulator is never touched and
    Stim never runs simctl delete unavailable.
  Registry entries, workspace directories, owned devices and records of removed
  projects; stale ledger entries, gone homes, stale build claims, expired
  leases, status caches
    maintenance prune, N. Kept: path absence cannot be proven (invariant 8),
    holder alive.
  Workspace logs over their cap; recordings and archives past retention;
  parked hosted devices
    maintenance prune, N. Kept: live session, live recording.
  Finished linked worktrees (branch merged, pull request merged or closed, or
  no commits of their own), after gc.worktreeGraceMinutes
    maintenance worktree check, N. Kept: uncommitted (archived first) or
    unpushed work, in use, leased, locked, pinned, cannot prove finished.
    A clean, ignored SwiftPM clone at its resolved revision under
    .build/checkouts/ does not count as a nested repository.
  Workspace idle idle.dormantDays (default 1): build outputs (android/build,
  android/.gradle, .build, .cxx, .dd DerivedData, a Cargo target/ but a Solana
  deploy/ keypair folder, worktree.outputs), owned devices, logs archived
    dormant reduction, N. Kept: running dev server or build, a process in
    the checkout, booted device, leased, driven, locked, hosted, pinned,
    idle.minutes 0; a target/ used in that time, locked, open, holding a
    mount or trim recovery.
  Build output in a checkout apps link to (exact plugin: the Exact checkout's
  host/ builds, never its target/ or node_modules), all of them idle as above
    dormant reduction, N. An app whose link cannot be read counts too.
  The same: node_modules and ios/Pods of a linked worktree, recorded so the next
  Stim command restores them with worktree warm, or asks for an install
    dormant reduction, N. Kept: source checkout, under 256 MB of its own (a
    copy-on-write clone), in use, a running process inside, pinned.
  Parked devices
    rung 2, H until the level clears, C all.
  Shared caches trimmed to half their caps; at C every registered cache
  emptied, the fingerprint index and memo
    rung 3, H and C. Kept: entries a running build protects, report-only
    caches, detected ones in a scoped STIM_HOME. At C, freed bytes are the
    volume's positive free-space gain, not a cache size walk.
  Cargo target/ stale profiles and incremental/ data, last in rung 3
    rung 3 after the caches, largest target first by its last recorded size,
    while its own volume is short, H and C. Kept: as the cap trim above.
  Idle dev servers (idle 2 minutes) and outputs on a short volume
    memory pressure stops idle servers. On a short volume, rung 1 clears
    stopped workspace outputs after 2 idle hours at H or 2 minutes at C.
    Explicit --pressure high keeps the 2-minute wait for ordinary outputs.
    A linked worktree can lose its marked root target/ and apps/*/.build beside
    Package.swift after 2 idle hours at H or 2 idle minutes at C, even during
    worktree grace, while held unpushed or while its device is hosted on another
    machine. Pins, active agent sessions, builds and locks still protect it. Unmarked outputs wait.
  Owned devices, logs archived, idle 10 minutes (H) or 2 minutes (C)
    rung 4, H. Kept: as the dormant reduction.
  User data of an owned workspace AVD not booted for maintenance.olderThanDays
    rung 4 after the dormant stage, H; the next stim android cold boots it.
    Kept: its emulator runs, the workspace is in use or pinned with
    maintenance.keep.
  Idle Gradle and Kotlin daemons, unused watchman, unpinned Gradle versions (C:
  all unpinned), TMPDIR leftovers, old temp folder entries (C: 1 day), worktree
  trash, Xcode test clones and DerivedData (H: unused 2 hours; C: 2 minutes)
    rung 6, H. Kept: a build running, a project pins it, modified within 24
    hours, Xcode builds or tests.
  Every device recording and archived logs, recordings and retained agent actions
    rung 8, C. Kept: a recording being written, those of a workspace pinned
    with maintenance.keep or in use (checked again under the workspace's
    native-run claim); worktree archives and archive records.
  Caches Stim does not own: npm (npm cache clean --force), npx folders no
  running process names, Yarn 2+'s global cache, Yarn (yarn cache clean),
  pnpm (pnpm store prune), Bun (bun pm cache rm), CocoaPods (pod cache clean
  --all), ccache (ccache --dir <dir> --clear), Homebrew (brew cleanup
  --prune=all, with HOMEBREW_NO_AUTOREMOVE=1), Gradle caches/modules-2,
  caches/transforms-N, caches/<version>/transforms and caches/build-cache-N
  under GRADLE_USER_HOME, Xcode's CompilationCache.noindex, Cargo's
  registry/src and git/checkouts under CARGO_HOME, sccache's local cache,
  React Native's downloads in ~/Library/Caches/ReactNative except
  spm-artifacts
    rung 9, H and C, never in a STIM_HOME-scoped home or in the in-process
    ladder a build runs at disk.hardFloorGb; only the stim-daemon (at most
    hourly per level on separate clocks, while the disk is still short) and
    stim gc run it, stopping at H once the high target clears. stim gc with
    no --pressure that measures H or C measures free disk again after the
    earlier rungs and runs it only if the disk is still short; stim gc
    --pressure high|critical always runs it. Each through the
    tool's own command, listed with its size before and after. Kept: the tool
    is not installed, a process of that tool runs, processes cannot be
    listed. npx folders also stay while their Stim runs from them or an npm
    exec runs that no process under it ties to a folder. Plug'n'Play projects
    need yarn install after Yarn 2+'s global cache goes. npx folders, Yarn 2+'s
    global cache, Gradle (modules-2, transforms-N, <version>/transforms,
    build-cache-N), SwiftPM, Xcode's compilation cache, Cargo, sccache and
    React Native have no command, so Stim renames each
    directory aside to a .stim-delete-* sibling on the same volume and deletes it, only while
    no Stim build lock or build slot is live or unresolved and no matching
    tool process runs (rung 6 stops idle daemons first); a cache directory that is itself a symbolic link is kept
    with a remedy to remove its target yourself. npm is found by
    npm_config_cache (or NPM_CONFIG_CACHE), else ~/.npm; Yarn by
    YARN_CACHE_FOLDER or the platform default; pnpm by PNPM_HOME/store or the
    platform default, so no package manager runs on a dry run; only an acting
    run executes the clean commands, with COREPACK_ENABLE_NETWORK=0.
    The daemon's pressure passes leave a cache whose clean failed or freed
    nothing alone for 24 hours or until it grows by 256 MB, and a temp folder
    entry they could not delete for 24 hours; stim gc always tries again.
  Node versions under nvm, rustup toolchains and Android NDKs no known
  project uses
    rung 9, H and C, after the other rungs, while the volume is short. Kept:
    what a known project pins (Node pin files, rust-toolchain(.toml),
    ndkVersion), nvm aliases, rustup's default, a version a process uses, a
    Node version with global packages besides npm and corepack; all of a
    tool while a pin cannot be read. At most hourly in the daemon. Through rustup toolchain
    uninstall; a Node or NDK directory is deleted while no Stim build runs.
  Android system images no AVD uses
    maintenance sweep at N (14 days) and rung 9 at H (3 days) and C (1 day),
    with sdkmanager --uninstall (else the directory is deleted). Kept:
    modified within the staleness window, an emulator or SDK tool runs,
    maintenance.olderThanDays is 0, or an AVD cannot be read.
  ~/.cache/exact,
  Bun's cache while its global store is used, a .pnpm-store beside known
  projects, React Native's spm-artifacts and
  ~/Library/Caches/sentry-react-native, which app builds link into
    rung 9, C only, reported only, with the command, never deleted.
  Idle node_modules and ios/Pods
    rung 10, H and C, on a still-short volume: linked worktrees (dormant for
    idle.dormantDays first; at H min(2 days, idle.dormantDays), at C 2
    minutes), then main checkouts (at H min(5 days, idle.sourceDormantDays),
    at C min(1 day, idle.sourceDormantDays); off when idle.sourceDormantDays
    is 0), largest private size first in each tier. Kept: in use, idle under
    the staleness window, no safe dependency mark after the rung refreshed it,
    or no measured private size above disk.criticalDependencyMinGb (1 GiB).
    A dry run counts only private bytes; deletion records the volume's gain.
    Setting idle.dormantDays to 0 turns off rung 10 entirely (every tier,
    including stim gc --pressure critical).

  At idle.dormantDays the dormant reduction and stage are the same work: a workspace
  with no activity for idle.dormantDays is reduced to its minimal size, by
  stim gc at every level and by the stim-daemon (hourly, never beside a
  ladder pass). Its node_modules and
  ios/Pods go only in a linked worktree, are recorded, and the next Stim
  command in it restores them with \`stim worktree warm\`, or, when warm cannot
  restore the same versions (its lockfile differs from the source checkout's,
  or the source checkout's dependencies were not installed from its own
  lockfile), refuses with STIM_DEPS_FAILED and asks for an install. A source
  (main) checkout's node_modules and ios/Pods are deleted in one case only,
  after those of every linked worktree: it has had no activity for
  idle.sourceDormantDays (7; 0 never; no activity means no Stim command, source
  file write, git write or commit, in the checkout and in every Stim workspace
  in it, registered or not; a worktree warm copying from it is activity when the
  warmed app has a Stim workspace in the source, and a running warm keeps it;
  runs from or works in it means a process whose working directory is in the
  checkout or whose command line names a path in it, and reading files in an
  editor with no process there is not activity), at any level. Nothing that
  runs from or works in it, builds, drives, leases, hosts or is pinned with
  maintenance.keep is touched, nor a checkout
  whose node_modules a linked worktree listed by git links to (a symlink at the
  same relative path resolving into the tree; links elsewhere and unlisted
  worktrees are not checked), nor a tree of unknown size at the 7-day
  rule (gc tries to measure it first), or that is not a real
  git-ignored directory with no tracked or unignored file and on its own volume. The deletion is
  recorded in the checkout's workspace; \`stim worktree warm\` in a linked
  worktree then says on stderr that the source has no installed dependencies
  to copy and since when, \`stim status\` and --json sourceDependenciesCleared
  show the same, and the record ends once they are installed again. A source
  checkout is kept longer for a reason: it is what new worktrees warm from,
  so keeping it installed is worth more than keeping one worktree installed.
  Only git-ignored regenerable
  directories are deleted: a real directory inside the checkout whose files git
  ignores, with no tracked or unignored file, not reached through a link.

  Dependency folders are disposable: maintenance and stim gc delete the
  node_modules and ios/Pods of idle workspaces, and a finished or discovered
  worktree with them, without looking for edits made inside. Make a library fix
  a patch (pnpm patch, yarn patch, patch-package or a Podfile post_install
  hook) and commit it. A pnpm patch edit folder is copied to
  $STIM_HOME/rescued before its node_modules goes.

  Where it runs: an acting stim gc (and the API's collectGarbage) asks this
  home's stimd for a pass, starting one whatever daemon.mode says; with
  daemon.mode off that stimd exits once the pass ends. stimd's config and
  environment apply, not the STIM_* variables of the gc command. With no stimd
  it fails with STIM_DAEMON_UNAVAILABLE and runs nothing. A gc with no
  --pressure, or a level at or below that of a pass running or queued (the
  daemon's maintenance pass is normal), joins it and prints "Joined the
  <level> pass ..." with its actions; a higher level queues one pass after it.
  A pass the daemon runs for disk pressure frees only the volumes under
  pressure. Interrupting gc stops its pass only when no other request waits
  for it; completed actions stay. A stimd that stops during the pass fails gc
  with STIM_DAEMON_UNAVAILABLE: run it again. A dry run stays in process.
  Full disk: gc gives back the 1 MiB maintenance disk reserve
  ($STIM_HOME/maintenance/disk-reserve) before its pass, so it can start at
  0 bytes free, and writes it again when the pass ends.

PARKED HOSTED DEVICES
On a hosting Mac, gc --dry-run lists parked hosted iOS/Android devices by session,
client id, device label, parked time and private-home ledger ownership.
An acting gc takes each session claim and deletes through the packaged stop worker
in that session's home, at every level; held claims, changed sessions and unverified ownership
keep the device. Android deletion also requires the AVD to be visible from this
shell; otherwise run gc with the server's ANDROID_AVD_HOME/HOME. Devices no longer
listed in their session ledger are already removed and skipped. An unreadable
journal keeps every hosted device. The CLI never writes
the server journal: stim-server reconciliation clears the parked marker after
successful deletion leaves the session ledger empty.

OTHER STIM HOMES (REPORT ONLY)
Every Stim home other than ~/.stim that creates a workspace or a device lists
itself once in ~/.stim/machine/homes/homes.json, which ignores STIM_HOME: its
path, creation time, last-seen time (refreshed at most every ten minutes) and
the simulator UDIDs and AVD names its created-devices ledger lists. Homes
inside ~/.stim, such as the private homes of hosted sessions, are not listed.
A list that cannot be read or written never fails the command that tried.
gc --dry-run lists the other homes that still exist: size (1h cache), workspace
count, last-seen time, the devices their ledgers name (owned by that home,
never this one) and the exact commands that tear each down, from the root of
each linked worktree, or from the project folder in a source checkout:
\`STIM_HOME=<home> stim worktree remove\`, then
\`STIM_HOME=<home> stim gc\`, then removing the directory. A scoped
STIM_HOME lists nothing: it owns only its own ledger.
A home whose directory is gone from a mounted volume is listed as gone, and
its last-known devices that are still on this machine appear as "orphaned from
<home>" with the command that deletes each by hand. On a volume that is not
mounted nothing is claimed and the entry stays. gc never deletes or tears down
another home. \`gc\` removes only the list entry of a gone home with no
device left on this machine, after re-checking it under the list lock.

AGENT-DEVICE (REPORT ONLY)
gc --dry-run reports agent-device runner builds by platform and entry, last use,
agent-device and Xcode versions, sessions, logs, other state, workspace state
and hosted driver state. Stim never selects this state as a cache.
Stim never trims or deletes the shared runner builds, sessions, logs and other
state or the hosted driver dir; a workspace's own agent-device dir goes only with its workspace.
A live owner or runner lease marks an entry in use. A lock marks it in use only
when its owner is live or unknown. Unreadable lock owners and unreadable or unknown
leases conservatively mark entries in use. Dead lock owners and leases do not.
Use agent-device's own tooling or remove directories yourself to clear unused
state.

SWIFTPM CACHE
gc --dry-run also reports the user-level SwiftPM cache after agent-device:
~/Library/Caches/org.swift.swiftpm on macOS, or org.swift.swiftpm under
XDG_CACHE_HOME (default ~/.cache) elsewhere. It is shared by every SwiftPM
build on this machine, so it is never in caches and never changes actionable.
Only rung 9 removes it, at critical: for a measured critical only
while its volume is still under the critical level after the earlier rungs,
and under --pressure critical whatever its volume, and only while no Stim build lock or build slot is
live or unresolved and no swift-build, swift-package, swift-frontend,
xcodebuild or SourceKitService process runs. It renames the directory aside on
the same volume and deletes the renamed copy.

GRADLE VERSIONS
\`stim gc --dry-run\` lists, and \`stim gc\` at high or critical removes, the
caches/<version> and wrapper/dists/gradle-<version>-* directories under
GRADLE_USER_HOME of each Gradle version no registered project pins, read from
the wrapper of each project's Android Gradle root and root. Nothing is deleted
while a process that may be Gradle using this home runs: a Gradle main
class, a Gradle wrapper or distribution jar, or a java process naming a path
under the home, unless it names no such path and every gradle.user.home or
-g it names is an existing Gradle home elsewhere, while ps fails, while no Stim config
exists, while a registered project is missing or its pin cannot be read,
while a Gradle directory cannot be listed, or while caches, wrapper or
wrapper/dists is a symlink or resolves outside the home;
sections.gradleVersions.blocked names the reason. A version is also kept
when one of its paths is not a plain directory inside the home, when an
entry under it cannot be listed or stat'd, when it holds more than 500000
entries, or, at high, when anything under it changed within
maintenance.gradleVersionIdleDays days (critical ignores that age).
Right before removal gc lists processes and reads pins again, then renames
each directory to a .stim-delete-* sibling and deletes it. A later gc at high
or critical finishes any .stim-delete-* left by a failed
removal, even while the versions are blocked (not while the home is outside
a scoped STIM_HOME or its layout is unsafe), since nothing uses those
directories, and reports it again when that fails; automatic maintenance
never touches them. Rung 9 uses the same convention for modules-2,
transforms-N, <version>/transforms and build-cache-N in caches/, the SwiftPM
cache and Xcode's
CompilationCache.noindex: a later gc finds and finishes a leftover beside each
and measures it, and a removal that fails after the rename is reported as failed
with the bytes still left aside. jdks and the other shared Gradle caches are never
deleted; modules-2, transforms-N, <version>/transforms and build-cache-N go
only in rung 9 (THE
PRESSURE LADDER).
With STIM_HOME set, gc deletes nothing in a Gradle home outside it. Pressure
ladder rung 6 (daily in the age sweep, at once under disk pressure, and in
gc at high or critical) first stops
the idle Gradle and Kotlin daemons using the common identity, idle and build
checks, then deletes versions unmodified for maintenance.gradleVersionIdleDays
days (7; 0 keeps the versions) once every Gradle process that keeps one was
such a daemon.

OTHER TOOLS' MACHINE-WIDE CACHES
gc --dry-run also reports large caches other tools keep for the whole machine,
each with its size and the owning tool's own remedy. Rung 9 and the runtime
cleanup (THE PRESSURE LADDER, RUNNING GC) delete only what they name; every
other entry here is report only:
- Gradle version caches and wrapper dists under GRADLE_USER_HOME (default
  ~/.gradle) for versions no registered project pins in the
  gradle/wrapper/gradle-wrapper.properties of its Android Gradle root
  (android.gradleRoot, default android, relative to the app, inside the
  repository; a custom root must hold settings.gradle and the module's build
  script) or of the project root, and caches/modules-2. A registered project
  that is missing, whose settings cannot be resolved, or whose wrapper cannot
  be read or names no Gradle version is named, since it may still pin a
  listed version; every version a readable wrapper of it pins still counts as
  pinned. A directory that cannot be listed adds a notice and marks the
  section incomplete.
  Gradle removes version caches and modules-2 entries unused for 30 days on
  its own. The remedy for a version is stim gc --pressure high
  (see GRADLE VERSIONS); modules-2, transforms-N, <version>/transforms and
  build-cache-N go only in rung 9. A listed
  version's caches/<version>/transforms directory is shown on its own with its
  size, the part deleting it frees ("its own" on APFS) and the manual remedy
  rm -rf <dir>; Gradle extracts the transforms again on the next build. The
  transforms of a version a registered project pins are not listed.
- iOS simulator runtimes with their simulator count. Only a deletable
  runtime no simulator uses gets xcrun simctl runtime delete <id>, which gc
  runs at every level; the only installed runtime stays. A runtime simctl
  lists without a registered image is sized from its MobileAsset and has no
  remedy, since simctl cannot delete it.
- Xcode device support entries under ~/Library/Developer/Xcode/*DeviceSupport.
  Xcode copies an entry again when that device next connects.
- Xcode DerivedData directories (~/Library/Developer/Xcode/DerivedData) whose
  info.plist WorkspacePath is gone from a mounted volume, with the size, the
  recorded path and the remedy rm -rf <dir>; Xcode builds the project again if
  it returns. A directory without a readable WorkspacePath, with a relative
  path, or whose path is on a volume that is not mounted is not listed. The
  age sweep (rung 6) deletes a listed one unused for maintenance.olderThanDays.
- agent-device runner builds grouped by agent-device and Xcode build version,
  compared with the installed agent-device and Xcode. agent-device has no
  prune command; remove an entry not in use by hand.
$STIM_HOME/machine-cache-usage.json caches the report for 10 minutes or until
its directories change. Private folder sizes are reused for 1h. Only unused
runtimes and rung 9 caches are deleted; the rest never change actionable.

LINKED WORKTREES
  \`stim worktree remove\` works with any linked worktree, warmed or not.
  Git registration identifies the worktree; a Stim registry entry is not
  required. Before it reclaims anything, the command refuses a worktree git
  has locked (unlock it first; --force does not override) and, without
  --force, uncommitted or unpushed work and initialized submodules. It then
  reclaims any owned resources it finds and removes the linked checkout.
  Before git removes it, the command renames the worktree's ignored
  directories (node_modules, ios/Pods, build outputs) into
  $STIM_HOME/trash/<entry>, so git removes a light tree, and a detached,
  low-priority rm deletes the entry after the command returns. Disk is freed
  when that rm finishes. Through the programmatic API (createStim), the entry
  is deleted before the call resolves. A directory that does not rename stays
  for git to delete as before; on Windows, or when $STIM_HOME is on another
  volume, nothing is renamed. When git refuses the removal, the directories
  are moved back. Each entry holds an ownership claim while the command or its
  rm uses it; gc reports every directory under trash with its size ("deleting"
  while a removal holds it) and, for an entry Stim wrote, its source worktree.
  gc at high or critical deletes only a remove-* entry with a valid trash.json whose
  claim is free and whose worktree path is gone, which finishes a removal that
  was interrupted, and keeps any other directory. An entry whose worktree path
  still exists, as after a removal killed between the rename and git, stays
  with the reason; if that worktree is the one the entry came from, run
  \`stim worktree remove\` on it to finish the removal.
  gc never moves the directories back. Warm uses the same trash for the
  known paths it deletes from a copy (such as a copied .pnpm-store); gc
  at high or critical deletes such an entry (trash.json kind warm) once its claim is free,
  whatever the state of the worktree.
  When git still refuses the removal, the kept ownership record no longer
  names the devices that were parked or deleted. A workspace that is in use
  (see IN USE below) keeps its directory, devices and registry entry, and the
  command reports why. Git-created
  branches stay. A branch with an existing Stim ownership record is deleted
  only when it has no unique commits.

IN USE
  gc and worktree remove never delete a workspace's directory or checkout
  while it is in use: its dev server supervisor is running or
  cannot be verified, a \`stim ios\`, \`stim android\` or \`stim stop\` run
  holds its native-run.lock, a live or unresolvable build lock or slot names it,
  or its managed tunnel or managed remote lock is held. Build outputs follow
  the narrower rule in WORKSPACE BUILD OUTPUTS (\`guide cleanup disk\`): only
  a build, a running macOS app, or an ios, android or macos run in the last
  15 minutes keeps them. The deletion holds
  native-run.lock itself, so no native run can start partway through.
  \`worktree remove\` waits up to 60 seconds, saying so on stderr, for a
  background pass holding that lock, not for an ios, android, stop or share
  run. A lock
  that names no workspace blocks nothing, because every build also holds its
  own workspace's native-run.lock; gc lists it with the command that removes
  it. \`worktree remove\` re-checks uncommitted and unpushed work under its
  removal locks, just before it reclaims anything. It refuses, even with
  --force, a worktree that an installed stim service runs from
  (STIM_WORKTREE_SERVICE). A project root whose
  existence cannot be read (a permission error) is never treated as deleted.

SWEEPING FINISHED WORKTREES
  Every \`gc\` looks at every registered project root,
  every workspace.json root, and every linked worktree \`git worktree list\`
  shows for a registered project's repository. It groups them by git worktree
  and reports each linked worktree with the reason it is removed or kept. A
  worktree is managed when a registered project or a workspace.json root lies
  in it, or when discovery finds it (DISCOVERED CHECKOUTS below); a linked
  worktree that none of these names (with maintenance.autoDiscover off, the
  default, or in a scoped STIM_HOME, every one outside maintenance.managedFolders
  that no stim command ran in) is reported as not-registered and kept, however
  merged or idle; \`worktree remove\` still
  removes it on request. A worktree is finished when
  its branch is merged into the default branch, or its pull request was
  merged or closed (PULL REQUESTS below). A clean worktree with no commits
  of its own counts as finished once idle (NO COMMITS OF ITS OWN below).
  At critical gc also removes
  one that is idle: no recorded use for 7 days; a
  worktree whose last use is unknown is kept, unless it has no commits of its
  own beyond the default branch (NO COMMITS OF ITS OWN below). Each needs a
  clean state, except a finished one whose changes are archived;
  a worktree is kept when it is the source checkout, bare, locked, pinned by maintenance.keep, holds
  another worktree (worktree remove refuses it too), in use (the sweep also
  counts a running Claude Code session, a Codex or T3 Code thread active in
  the last 30 minutes (except finished T3 delegated tasks), or a running
  or recent Antigravity conversation whose
  working directory is in the worktree),
  not known to this Stim home (not-registered: no project, workspace.json root
  or discovery source of this Stim home names it),
  dirty and not finished, or dirty and finished when its changes cannot be
  archived (ARCHIVED CHANGES below; untracked files count; a Podfile.lock
  that Pods/Manifest.lock matches, or that matched when gc deleted Pods (project.pbxproj always counts) and
  watchman's untracked \`.watchman-cookie-*\` files alone do not), a tracked file
  marked assume-unchanged or skip-worktree with the file on disk (hidden from
  git status; sparse-excluded files do not count), which is never archived, unpushed
  (commits no remote-tracking ref or other local branch reaches), or has
  initialized submodules. The report leaves out the
  source checkout and roots outside git.

  Each worktree line also shows its in-tree build state: the size of the
  build and dependency directories the pressure ladder clears (DISK PRESSURE
  above) and a root .pnpm-store, largest first (APFS clones count in full).
  A directory laid out as Xcode DerivedData under another name than .dd, such
  as a rn-tester build-device, is listed too, marked "xcodebuild output,
  never deleted" (JSON reportOnly: true); gc and the idle stage never delete
  it, and a .dd or android/.cxx of a worktree that is no registered
  workspace is listed and never deleted either. DerivedData, CMake output,
  node_modules and Pods also show what deleting them frees as "its own".
  A size comes from the disk-usage cache while it is under an hour old and
  no entry was added to or removed from its directory since (a build that
  only grows files deeper inside shows within the hour); otherwise gc runs
  one du per directory, 4 at once, 10 seconds each, and a directory du did
  not finish shows "size unknown". du counts hard links shared between two
  directories in both. gc never deletes them on their own;
  the JSON field is buildState. Only directories of this worktree count,
  not those of a worktree nested inside it.

  A directory directly under a registered repository's .worktrees/ that
  \`git worktree list\` does not show and that no git knows (no .git, or a
  .git file whose gitdir is gone, as after a prune) is listed under "Directories under .worktrees that git does
  not list as worktrees" with its size and the rm -rf command, and never
  removed: gc cannot check it for uncommitted work. Look through it first.

  IN USE means its dev server supervisor runs, a stim ios, android or stop
  run holds its native-run lock, a live build lock or slot names it, a
  managed tunnel or remote lock is held, an owned simulator or emulator of
  the workspace is booted (an agent-device session needs one), or it holds
  an unexpired device lease. When the simulator or emulator list cannot be
  read, the worktree counts as in use. A device left booted keeps the
  worktree until \`stim stop\` in it, or its idle stage, shuts the device
  down. A simulator that \`stim stop\` left booted for its grace period
  (\`guide lifecycle pool\`) does not keep it. A worktree that holds the running stim or the realpath of
  the \`stim\` on PATH is in use too, and \`stim worktree remove\` refuses it
  even with --force, as it refuses an installed stim service's checkout.

  RECENT ACTIVITY keeps a worktree gc would otherwise remove until
  gc.worktreeGraceMinutes (120 by default, \`guide settings\`) have passed
  since the latest of: a write to its git index, HEAD or HEAD reflog, a write
  to its Stim workspace state or log files, and, for a merged branch, the
  committer date of the commit that brought it into the default branch, or
  the time its pull request was merged or closed, and, for a dirty finished
  worktree, the newest change to its uncommitted or untracked files. That
  window is when an agent that just merged runs \`stim stop\` and \`stim
  worktree remove\` itself. The reason is recent-activity, and the report
  and the JSON eligibleAt field say when it becomes removable. When that
  activity cannot be read, the worktree is kept (reason activity-unknown).
  0 turns the grace period off.

  FRESH STATE: an acting \`gc\` and the maintenance worktree check fetch the
  default branch and ask gh as MERGED and PULL REQUESTS below describe. The
  worktree check runs in the background when a stim command starts a
  maintenance pass that has it due, every maintenance.worktreeCheckMinutes;
  plain gc never starts one. It writes each pull request lookup into the
  cache \`status --watch\` also writes. A dry run (gc --dry-run) runs no
  fetch and no gh: it judges merges from the existing origin/<default> ref and
  takes a pull request from that cache when it records the worktree's current
  branch and HEAD. Both count as fresh while they are younger than twice the
  worktree check interval, and never less than 10 minutes. A merge found
  against the existing ref stays true as the default branch moves on, so a
  report calls a worktree removable only on facts fresh state keeps, with
  three exceptions: a force-push that dropped the merge from the default
  branch, a pull request reopened since the lookup, and the grace period of a
  pull request merged or closed after its merge commit was made. A kept worktree whose
  verdict fresher state could change says "merge state not refreshed", and
  its reason not-merged becomes merge-unknown. With daemon.mode off or
  maintenance.removeFinishedWorktrees false the check never runs, and only
  an acting \`gc\` refreshes. It always collects fresh state
  before it removes anything; \`stim worktree remove\` run from a report
  checks only for uncommitted and unpushed work.

  MERGED means, with the default branch taken from origin/HEAD, after a
  \`git fetch origin <default>\` per repository (30s timeout, no credential
  prompt; skipped when that checkout fetched in the last 10 minutes; FRESH
  STATE above for a report):
  - HEAD is reachable from origin/<default> through a merge commit, and the
    branch's reflog shows a commit made on it that HEAD contains. A branch
    with no commit of its own -- fresh, cut from another branch, or reset
    onto one -- is not merged.
  - the branch changes the tree, and either it has no merge commits and every
    commit since the merge base has the same \`git patch-id --verbatim\` as a
    commit on the default branch (a rebase merge), or its whole diff since the
    merge base has the same verbatim patch id as a commit there, compared on
    the files the branch changes (a squash merge).
  From git alone, a squash merge whose content changed during the merge (a
  conflict resolution, a suggested edit, even whitespace) does not match, and
  neither does a fast-forwarded branch or a stacked pull request merged after
  the one below it; the pull request check covers those. When origin/HEAD is not set, the fetch fails, or git
  cannot answer, the state is unknown and never counts as merged (reason
  merge-unknown, with the remedy). A squash- or rebase-merged branch whose upstream is gone (deleted
  after the merge and pruned locally) has commits only it reaches; they do
  not block removal, because their change is on the default branch, and the
  branch is kept.

  NO COMMITS OF ITS OWN: a worktree whose HEAD the default branch contains
  and whose branch has no commit made on it (fresh, cut from another
  branch, reset onto one, or a detached HEAD; the MERGED rule above) holds
  nothing git would lose, but looks the same as one just made by git
  worktree add. gc and the maintenance worktree check remove a clean
  one without an open pull request once the RECENT ACTIVITY sources above
  are older than gc.worktreeGraceMinutes and maintenance.protectRecentHours
  (2 hours by default), and never younger than 5 minutes (reason
  recent-activity until then, activity-unknown when they cannot be read).
  Removal re-checks, under the removal locks, that
  HEAD did not move and the worktree is still idle, and \`stim worktree
  remove\` still refuses dirty or unpushed work. A process Stim does not
  track, such as a benchmark run from a detached build, does not keep it.

  ARCHIVED CHANGES: a dirty worktree that is otherwise finished, idle past
  RECENT ACTIVITY and not in use is archived, then removed, by gc
  and the maintenance worktree check. One no stim command ran in needs a merged
  pull request for it: a closed one, or a merge without one, keeps it. Under the removal locks Stim writes
  \`git diff --binary HEAD\` (staged and unstaged changes together) to
  tracked.patch, the untracked files git does not ignore to untracked.tar,
  HEAD's commits the default branch lacks to head.bundle,
  with a manifest.json naming the branch, HEAD, pull request and files, in
  $STIM_HOME/archive/worktrees/<repository>/<branch-or-dir>-<timestamp>/.
  Ignored files (node_modules, build output) are not saved. It verifies the
  patch with \`git apply --check -R\`, the tarball's file list, and that no
  archived file changed, again just before git removes the worktree; any
  failure keeps the worktree and deletes the archive. It also keeps a
  worktree whose archive.enabled is false, or false for a project registered
  inside it, with archive.maxAgeDays or
  archive.maxTotalGb 0, whose untracked files or patch exceed
  archive.maxTotalGb, whose archive would leave less free disk than
  disk.hardFloorGb, whose staged version of a file differs from its
  working tree, or that holds an untracked nested repository. Archives are 0700 and 0600 with no
  redaction, so an untracked secret such as a .env file that git does not
  ignore is saved; use archive.enabled false for a sensitive repository. A
  \`git status\` or editor refresh that rewrites the index restarts RECENT
  ACTIVITY. The removal line and the gc
  and maintenance logs name the archive and the restore commands; head.bundle
  exists only when the default branch lacks HEAD, and lets the restore work
  after the branch is deleted:
    git -C <repository> bundle unbundle <archive>/head.bundle    (with a bundle)
    git -C <repository> worktree add --detach <path> <HEAD>
    git -C <path> apply <archive>/tracked.patch
    tar -xf <archive>/untracked.tar -C <path>
  Archive retention, which runs before and after each new worktree archive
  and after each removal that archives a workspace, deletes worktree archives
  older than archive.maxAgeDays. A new archive that would not fit beside the
  others in archive.maxTotalGb keeps its worktree instead, so the oldest are
  deleted for size only after that cap is lowered. An archive whose removal
  is still running holds an ownership claim and is never deleted. Plain \`stim worktree remove\` never archives; it
  refuses dirty work as before.

  PULL REQUESTS: with fresh state, gc runs one \`gh api graphql\` query per
  repository that asks for the 20 newest pull requests of each linked worktree's branch, as
  \`gh pr list --head <branch> --state all\` would, and for those of its HEAD commit, and for each worktree
  takes the pull request whose head is HEAD, else one whose head contains
  HEAD. A pull request whose head HEAD is past ("PR #12 merged, and HEAD has
  commits it does not"), one unrelated to HEAD (an older use of the branch
  name), and one from a fork that is not one of the repository's own remotes
  (a stranger's fork reusing the branch name) do not count; a pull request
  opened from the user's own fork counts like any other. A merged or closed
  one makes the worktree finished under the same clean state. Merged, its
  commits are kept on GitHub, so local commits whose remote branch was
  deleted do not block removal. Closed, they do: a closed pull request whose
  remote branch is gone keeps the worktree as unpushed. An open pull request
  never makes a worktree finished. When gh is
  not installed, not signed in, rate limited, or fails, the JSON pullRequestUnknown field
  and the report say why, and gc judges from git alone. A detached HEAD, and a
  branch whose name finds none (a local branch named otherwise) or only ended ones
  unrelated to HEAD, go by the HEAD commit: a merged
  pull request of the repository whose head is or contains HEAD makes it
  finished; an open or closed one, a HEAD that origin/HEAD contains or cannot be compared with, an unknown
  commit or a failed lookup does not. A dry run says "not checked" until an acting pass looked.
  \`stim worktree remove\` makes the same check when local-only commits
  alone would refuse the removal, and accepts a merged pull request whose
  head is or contains HEAD.
    stim gc --dry-run    # report merged worktrees from local state
    stim gc              # refresh, then remove them
  An acting gc runs the \`stim worktree remove\` pipeline, never --force,
  on each removable worktree. That pipeline re-inspects the worktree and
  re-checks use and recent activity under the removal locks, and idleness
  for an idle worktree, an unchanged HEAD for a merged one, or both for one
  with no commits of its own, then parks
  devices through the same teardown and handles the
  branch exactly as a manual \`stim worktree remove\`, which keeps the
  checkout when its HEAD moves while devices are reclaimed. A worktree that
  changed since the report is kept with the reason. A worktree that fails is
  reported, gc exits 1, and the sweep continues.

THE PRESSURE LADDER
  A dry run's sizes are apparent unless the rung reports private bytes, as
  rung 10 does. A run reports how much free disk actually rose, so files APFS
  shares with a clone, such as node_modules a warm copied, can free 0K.
  Every level runs the automatic maintenance plan and the dormant reduction
  (the table under RUNNING GC, which also says what each rung keeps). Above
  normal gc forces the ladder (\`guide lifecycle budget\`) to the level, every
  rung to its end, in this order:
    0  booted parked simulators
    2  parked devices (high until the level clears, critical all)
    3  shared caches: trimmed to half their caps at high; at critical emptied
       (compilation caches, Xcode's too, ccache, build cache except entries in use, Metro
       cache, macOS artifacts, React Native and Android caches), with the
       fingerprint index and memo; then the Cargo trims, largest first
    1  stopped outputs from saved marks, with fresh safety checks: high
       refreshes due marks if short; critical skips unmarked outputs.
    4  the dormant stage: owned devices deleted and logs archived for
       workspaces idle 10 minutes (high) or 2 minutes (critical)
    6  idle Gradle and Kotlin daemons, an unused watchman, unpinned Gradle
       versions (critical: all unpinned), TMPDIR leftovers, old temp folder
       entries (critical: 1 day), the worktree trash, Xcode test clones and
       DerivedData, unused simulator runtimes
    8  critical only: device recordings not being written, and archived logs,
       recordings and agent actions
    9  toolchains no known project uses; critical only: caches Stim does not
       own and unused system images; ~/.cache/exact is only reported
   10  critical only: measured dependency trees above the minimum in idle
       linked worktrees (dormant first, then idle 2 minutes), while their
       volume is still critical
  stim gc --pressure critical is the free-everything command.
  It runs whatever daemon.mode says and covers every registered workspace,
  the one gc runs in included: its dev server stops and its devices shut
  down after 2 idle minutes under memory pressure (else idle.minutes), and
  its owned devices are deleted after 10 at high. It never touches
  a workspace with a blocker (a build, a driver, a lease or lock, a live web
  share, a hosted placement, unreadable evidence), except that a hosted iOS,
  Android or macOS placement still lets rung 1 take a linked worktree's marked
  target/ and apps/*/.build. maintenance.keep protects a workspace. Caches whose loss slows the next build go only for an idle
  workspace or at critical. \`stim revive\` resumes an idle workspace; the next
  \`stim ios\` or \`stim android\` creates the devices of a dormant one.

ORPHANED WORKSPACE DIRECTORIES
  A worktree deleted with \`git worktree remove\`, \`rm -rf\` or a /tmp wipe
  leaves its $STIM_HOME/workspaces/<name> directory behind with no registry
  entry. \`gc\` reads each directory's workspace.json and reports it under
  "Orphaned workspace directories" when the recorded project root is gone,
  its volume is mounted, no registry key equals it or sits under it, and the
  workspace is not in use. \`gc\` re-checks each one, then removes
  it. A directory with an unparseable workspace.json, or a root on an
  unmounted volume, is reported under Skipped and never deleted.
  A directory with no workspace.json that holds only leftovers of a removed
  workspace is reported the same way: maintenance.ndjson, log-error-index.json,
  ended-agents.json, empty lock files and an agent-device directory with no
  running daemon. It counts as gone when it is empty, or when the project
  root its maintenance log names maps to the directory name and is gone. Any
  other file (state.json, for one), a held lock or a log naming no root keeps
  it under Skipped. The empty directory report has no project root.
  Build output in storage.dir goes with its workspace. If that directory could
  not be used then, the removal recorded it, and gc lists the leftover here
  and deletes it once the directory is back, unless the workspace was made
  again (\`stim guide settings storage-dir\`).

DISCOVERED CHECKOUTS
A checkout no stim command ran in is managed like a registered workspace once
discovery finds it. By default (maintenance.autoDiscover false) discovery reads
only maintenance.managedFolders (a machine setting: absolute paths below the home
folder, a leading ~ expanded; the home folder and / are refused, and doctor
reports one that is not a folder): its direct children and the linked worktrees
of their repositories that lie inside it. With
  stim settings set maintenance.autoDiscover true --scope machine
it also reads direct children of the folders that hold the checkouts of
registered projects and linked worktrees (git worktree list) of every known
repository. While it is off, the daemon
still scans and measures, and stim doctor --discovered reports a note
(auto-discover-suggested) when checkouts only automatic discovery would reach
hold at least 10 GiB of measured build output, with both commands: turn it on,
or add their folders to maintenance.managedFolders. Rules below for siblings
and worktrees outside roots apply only with it on. The
node_modules and Pods of a main checkout only automatic discovery found stay
while the checkout does unless
maintenance.cleanAutoDiscoveredDependencies is true; its build outputs and its
finished worktree removal do not wait for it. It never affects registered
workspaces, maintenance.managedFolders checkouts or linked worktrees. A child counts only when Stim's project detection recognises it as
a project it handles, or it matches the godot, exact or nitro-ui plugin
(installed or not), itself or through a direct child of its apps, examples or
packages folder; a folder only a plugin manifest recognises gets no build
output except what that manifest declares, so a Godot project's android/build
stays and only the installed godot plugin empties .godot/ of what Godot
rebuilds (export_credentials.cfg, the keystore secrets, and editor state stay), while its dependency folders and finished linked worktrees follow the
usual rules; of a plain Node checkout (git, a root package.json) only its
finished linked worktrees are removed, nothing else; any other folder is ignored. A linked worktree gets the full
rules only inside its repository's main checkout folder, a folder holding a
known project, or a maintenance.managedFolders folder; another one in the home
directory and volume (~/.codex/worktrees) is cleaned, never removed, unless its
repository is plain Node. Nothing under the system temporary directory, and
nothing else in a dot-folder directly inside the home directory, is ever
touched, except inside a maintenance.managedFolders folder, which is always
considered; stim gc --dry-run lists the rest as outside the folders Stim
manages.
A worktree nested in a registered root is left to that workspace. The home
directory and / are never a folder that holds known projects. A scoped
STIM_HOME discovers only from its own maintenance.managedFolders, whatever
maintenance.autoDiscover says, and reads no repository. Discovery
registers nothing, writes nothing and recomputes each run; no git fetch runs in
a discovered repository. The worktree check asks for the pull requests of
discovered linked worktrees in the query PULL REQUESTS above describes.
The full scan only reports: at every maintenance.autoDiscover setting, no
pass or gc acts on a checkout because the scan found it; stim doctor --discovered lists those no other route
reaches and the command that adds their folder to maintenance.managedFolders.
The scan is a pruned walk of the home
folder, run by the daemon after a maintenance pass has acted (never before its
cleanup, never by a command): weekly, and also while the disk level is above
normal when no scan has run for an hour; a scan that failed or ended on a read that timed out is retried after an hour,
one that stopped at its folder cap or time budget is not.
The schedule is kept with the result, so a restarted daemon forgets nothing. It
skips ~/Desktop, ~/Documents, ~/Downloads, ~/Library, the media
folders, other volumes, symlinks, dependency or build folders, deeper
dot-folders, the Stim home and every dot-folder starting with .stim, the build
worker root, and the tool homes and caches among the home folder's other
dot-folders (.npm, .gradle, .cache and the like; .exact is entered), stops at a
recognised project and goes seven levels deep. A folder that does not answer within 3 seconds is recorded as unreadable, ends that scan early with the finds kept, and is read next scan. Name checkouts in ~/Documents with maintenance.managedFolders (macOS asks once). The scan has a 45 second budget,
checked before every read it makes (including every read of the project checks
below); when it runs out the scan ends truncated as a budget stop and keeps the
previous finds. It can overrun the budget by at most one read's 3 second timeout,
plus the time project detection itself takes on the folder it is recognising,
which is synchronous and cannot be interrupted. Revalidation of cached finds has
no total budget: each read is bounded by the 3 second timeout, and the number of
reads by detection's own caps (50 children per container, the home folder and up to
seven below it). Before project
detection runs on a folder, the manifests detection reads are proved safe, for
the folder, each ancestor down from the home folder, its apps, examples and
packages folders and their children: a manifest (any case) that is not a regular file, an
ios or android entry that is not a real directory, a symlinked apps, examples or
packages folder, or an Xcode container with no app dependency in package.json,
makes that subtree not a scan checkout, and a manifest or file metadata read that does not answer in 3
seconds ends the scan (cached finds stay unselected, not dropped). Not bounded:
the ancestors above the home folder, a file that becomes unreadable between that
check and detection, the ios and android directories detection resolves without
the walk entering them (checked to be real directories, not that they answer, so
a stalled mount point there is not detected), and what a pass reads inside a checkout once discovered. The result is
kept in maintenance/discovery-scan.json under the Stim home (when it ran, what
it found, what it could not read), which the daemon's census reads, so doctor
never walks the disk. A scan that fails or stops early keeps the previous finds,
and a finished one keeps those under a folder it could not read, which includes a
folder whose project check was denied by the system (it is listed unreadable, not
rejected). The census checks
each recorded checkout again before listing it: still a real folder (not a
symlink), on the home volume, below no skipped folder and still a project;
anything else is dropped. Checkouts the scan finds under a dot-folder of the
home folder are listed apart, because an installed tool cannot be told from a
checkout there. Cleanup does not look at PATH: a command linked into build
output, dependencies or a Cargo target breaks when that folder goes, until
rebuilt or reinstalled. A folder read with no answer in 3 seconds stays
pending (one per daemon thread), blocks other scan reads and skips a scheduled
scan; the scan stops there, keeping the previous finds. The
finished-worktree check inspects every discovered worktree with git (about 0.14
seconds each where measured). stim doctor's listing gives sizes "at least" while
incomplete. Adopting applies the full rules, worktree removal included:
ask the user. A scoped STIM_HOME never scans.
  stim settings set maintenance.managedFolders '["~/Developer"]' --scope machine
Idle, with no Stim activity record, means the newest of its source file writes
(git-ignored files included; node_modules, Pods and nested worktrees skipped,
and build, dist, target, .cache and similar folders skipped only where git
ignores them), its last commit and its git writes, for idle.dormantDays. A
process running from or working in it, an agent session in it, a pin by
maintenance.keep, a source scan that does not finish within 15 seconds, or
evidence that cannot be read keeps it. Its regenerable build outputs go when it is idle, and its
node_modules and Pods go too: a linked worktree's after idle.dormantDays (default
1 day), a main (source) checkout's after idle.sourceDormantDays (default 7 days; 0
never), by the same evidence, even where no stim command ever ran. For a main
checkout maintenance.managedFolders does not reach, their going needs
maintenance.cleanAutoDiscoveredDependencies. A linked worktree inside a
registered checkout is reduced the same way but never removed (not-registered). A
target directory at a checkout root whose CACHEDIR.TAG starts with the standard
CACHEDIR.TAG signature line and whose files git ignores counts as build output
for every checkout.
Removing a discovered worktree follows the registered-worktree rules (a clean
one that is merged, whose pull request ended, or with no commits of its own past
the grace, and a dirty one whose pull request merged), and at every pressure
level needs no process running from it and no agent session in it.
Git-ignored files in a linked worktree are disposable state: they never keep a
finished worktree and are deleted with it, even a .env or AGENTS.override.md
the main checkout lacks or holds differently. Keep what matters in the main
checkout or outside the repository.
Any change to a tracked file, even Podfile.lock or project.pbxproj, is dirty
work. Dirty work, tracked edits included, is archived, then removed with the
worktree, when its pull request merged (ARCHIVED CHANGES above); otherwise it
keeps the worktree. A tracked file marked assume-unchanged or
skip-worktree, which hides edits from git status, always keeps it. A pnpm patch edit folder
or a Solana keypair is copied to $STIM_HOME/rescued first (kept 30 days,
listed by gc and doctor). A finished registered worktree follows the
ignored-file rule too.
stim gc --dry-run lists the discovered checkouts and what each
would lose, or why it is kept; one whose scan ran out of time is listed under
Needs a person.

DELETED WORKTREES STILL REGISTERED
  A worktree deleted outside Stim keeps its registry entry; \`stim status\`
  marks it pathMissing. \`gc\` prunes every such entry whose folder is
  gone from a mounted volume. \`stim worktree remove <path>\` prunes one entry,
  and the projects registered under that path, the same way. Both keep an
  entry whose volume is not mounted, since the folder may come back.

TMPDIR LEFTOVERS
  \`gc --dry-run\` reports recognized entries directly in the user's TMPDIR
  under "TMPDIR leftovers", with their count, size and a remedy: Stim temp
  directories (stim-claim-*, stim-host-*, stim-fakehome-*,
  stim-hosted-macos-*, stim-server-*, stim-ws-*, stim-parity-*), xctrace recordings
  (instruments*.ktrace), SwiftPM temp directories (TemporaryDirectory.* with a
  six-character suffix, left by swift and xcodebuild, and any directory whose
  CACHEDIR.TAG names Swift Package Manager, as swift build --scratch-path
  leaves), and Metro's default cache (metro-cache holding only two-hex-digit
  buckets). \`gc\` at high or critical checks them again and deletes a
  Stim temp directory, recording, SwiftPM temp directory or Metro cache only
  when nothing in it changed for 24 hours. Metro recreates a deleted bucket,
  so a running Metro does not keep its cache. It keeps a Stim temp directory that contains or
  sits inside a registered project, holds a live or unverifiable ownership
  claim or a .lock directory that is not a claim set, or cannot be listed. It
  removes a stim-parity-* directory, with its git worktree registration, only
  when its Stim record names a process that has ended; one without that record
  stays. It judges each hosted agent-device launch in a
  stim-server-agent-device-* directory on its own, and removes one idle for 24
  hours once \`agent-device daemon status\` reports its daemon stopped; it
  never stops a daemon. The 2.0.0-rc.3 daemon state kept in that directory
  itself, with or without launches, is one more such entry. It
  keeps a recording or SwiftPM temp directory that cannot be read, every
  recording while an xctrace or Instruments process runs, and every SwiftPM
  temp directory while a swift or xcodebuild process runs, or when the process
  list cannot be read. Stim's own SwiftPM macOS builds run swift with the
  ambient TMPDIR, because SwiftPM keeps the locks for its shared caches there,
  so their temp directories land here too. Every other entry is never
  deleted. gc never follows a symlink and never acts outside TMPDIR.
  With STIM_HOME set it neither reports nor deletes them, because TMPDIR is
  shared by every Stim home. Pressure ladder rung 6 runs the same deletion
  daily in the age sweep, and at once under disk pressure.

TEMP FOLDERS
  The daily age sweep and rung 6 delete your own top-level entries in
  TMPDIR and /tmp (/private/tmp on macOS) whose whole tree, by mtime and
  ctime, is untouched for maintenance.olderThanDays (3; 1 at critical; 0
  turns it off), as macOS does at a restart. gc keeps an entry a running
  process has open or uses as its working directory (one lsof, or /proc on
  Linux, read again just before deleting), one holding a socket or pipe, one
  on another filesystem than its root, one it cannot read, one that holds or
  sits in a folder Stim manages, and one holding, at any depth, a git
  checkout with uncommitted changes or a commit on HEAD, a branch or the
  stash that no remote-tracking ref has (or more than 50 checkouts). It
  never lists symlinks, other users' entries, com.apple.*, TemporaryItems,
  homed, names with "lock" or ending in .pid, Metro file maps, Jest's cache or the
  TMPDIR leftovers above. \`gc --dry-run --json\` reports them under
  tempFolders. Not on Windows, and not with STIM_HOME set.

STALE STATUS CACHE ENTRIES
  \`stim status\` caches each folder's size under $STIM_HOME/disk-usage and
  each worktree's pull request under $STIM_HOME/pull-requests, which the
  maintenance worktree check and \`gc\` also write. The merge check
  caches each worktree's verdict under $STIM_HOME/git-merge. \`worktree
  remove\` drops the entries of the worktree it removed (its checkout,
  node_modules and workspace folder, its pull request and its merge
  verdict), not the size
  entries of its owned devices' data folders. \`gc\` reports the
  entries of a folder or worktree that was removed some other way under "Stale
  status cache entries", and \`gc\` removes them. An entry counts as
  stale only when the path it records is gone and its volume is mounted (a
  measured node_modules folder follows its checkout). An entry that records no
  readable path, one whose path cannot be checked, and one on an unmounted
  volume are kept and counted under Skipped. \`status\` measures a folder again
  if it comes back.

NAMED SERVER PORTS
  worktree remove, gc and automatic maintenance release named
  allocations without signalling their listeners. gc reports named
  allocations for missing workspaces; gc releases them. Unmounted or
  unresolved paths stay registered. Only ports stop stops a named listener,
  and stim stop does not touch named ports. See guide ports.

ON THE SOURCE CHECKOUT
  git cannot remove a repository's main working tree, and deleting the source
  checkout is not what anyone meant -- so there, and only there,
  \`worktree remove\` reclaims the ENVIRONMENT and nothing else: the owned
  devices are parked or deleted, the Metro port freed, the registry entries
  (including nested monorepo app dirs) dropped, and the global workspace
  directory deleted. The tree itself is never touched, which is also why the
  dirty-tree and unpushed guards do not apply on that path.
  Run from the checkout root it reclaims every registered project in the
  checkout. It keeps workspaces for projects in the same repository's linked
  worktrees, even when those worktrees are nested inside the source checkout.
  Run from a subfolder (for example apps/mobile) it reclaims only
  the nearest registered project at or above that folder and the projects nested
  under it, leaves the other
  projects' devices, ports and records alone, and refuses with exit 1 when no
  project is registered at or above it.
  It ends with:
    Reclaimed the environment; the working tree stays (it is the source checkout).
  A registered project directory that is not a git repo at all gets the same
  environment reclaim -- there is nothing else remove could mean there.
  Either reclaim archives each workspace it removes, as removal of a linked
  worktree does.

FROM A SUBFOLDER OF A LINKED WORKTREE
  A linked worktree is removed only when the target is its root: run from the
  worktree root, or pass the root path. Run from a subfolder (for example
  apps/mobile), or given one, \`worktree remove\` reclaims only the nearest
  registered project at or above that folder and the projects nested under it.
  It skips projects in the same repository's other linked worktrees, leaves
  the tree and the other projects alone, and refuses with exit 1 when no
  project is registered at or above it. It ends with:
    Reclaimed the environment; the working tree stays (it was run from a subfolder of the worktree).

The delete paths and \`stop\` do not check simulator occupancy. An explicit
\`stim stop\` shuts down this workspace's Stim-owned simulator, including a
simulator used by a UI-test runner. It never shuts down an unowned simulator.

If a delete fails, the device's config record is KEPT and the command reports
it. A record is what makes the device findable again, so it outlives a failed
teardown rather than turning it into an orphan.

WHICH stim-* DEVICES gc DELETES
  A \`stim-\` name is not proof that this Stim home made a device: every
  STIM_HOME names its devices the same way. gc deletes an unreferenced device
  only when this home created it: the device is listed in
  $STIM_HOME/created-devices.json, where Stim records every simulator and AVD
  it creates, or it predates that ledger and this home's config records it in
  the device pool or in a project as owned. gc lists any other stim-* device,
  including those another STIM_HOME created, under
  "Unrecognized stim-* devices" with the command that deletes it
  (\`xcrun simctl delete <udid>\`, \`avdmanager delete avd -n <name>\`, or
  \`rm -rf <dir>\` for AVD data with no registration), and
  never runs it. Boot, shutdown and teardown re-check ownership by the same
  rule, so a device that stops matching is left alone.
  Deleting an owned simulator also removes its launchd folder,
  /private/var/tmp/com.apple.CoreSimulator.SimDevice.<udid>, which holds the
  simulator's launchd.log and its SimSlim overrides and which simctl delete
  leaves behind. gc lists such folders whose UDID has no simulator in Xcode's
  device set under "Simulator launchd folders with no simulator", with sizes,
  and never deletes them: a simulator in another simctl device set is not in
  that list, and removing its folder would drop its SimSlim overrides.
  With STIM_HOME set, gc skips the device sweep because simulators and AVDs
  are machine-global, but pruning a dead project still deletes the devices its
  record marks as owned. gc lists them as to be deleted under "Device sweep
  notices"; every other stim-* device is reported as not touched. Parked
  devices that home's created-devices ledger lists are still deleted at high
  and critical and by the age sweep; a pool record it does not list is kept,
  with that reason.

ANDROID DATA WITHOUT A REGISTRATION
  \`gc\` also reports stim-*.avd directories whose .ini registration is
  gone. \`gc\` rechecks the directory, emulator process locks, and
  current workspace and pool references before removing that data. A registration
  under any name that points at the directory protects it. User AVDs, symlinks
  and unverifiable storage stay. The no-config and scoped-STIM_HOME
  sweep guards apply to these directories too.
  A partial avdmanager deletion is a failure even if the tool exits successfully.
  The owning workspace or pool record stays for a retry. If removing orphan
  data fails, its remaining directory is reported as stim-gc-<id>.avd on the
  next sweep.

BUILD LOCKS
  \`gc\` also reports the single-flight build locks (above): the ones whose
  builder is no longer running are debris a reboot or a kill left behind, and
  \`gc\` clears them. A lock whose builder IS running is a build in
  progress -- it is named in the report and touched by nothing, because
  removing it would put a second workspace on the same compile.
  \`gc\` also removes the empty directories under ~/.stim/process-locks
  that removed projects and worktrees leave behind; it never touches a lock
  that holds a claim. The daily age sweep removes them too.

DEVICE LEASES
  A workspace can hold a timed lease on a physical device. The lease is one
  file under ~/.stim/device-locks, and it expires on its own. \`gc\` reports
  the lease files whose expiry has passed; \`gc\` removes those
  files, re-reading each one under its own lock first, so a lease renewed in
  the meantime survives. The daily age sweep removes them the same way, and
  keeps one whose workspace is pinned with maintenance.keep or in use. Two
  kinds are reported and KEPT: a file that does
  not parse, which no run may take the device around, and an unexpired lease
  whose holder directory is gone. \`stim status\` lists every lease file with
  its holder and expiry, including holders no config knows. \`stop\` and
  \`worktree remove\` release the leases of the workspace they act on, and
  nothing else deletes a lease file but the daily age sweep, for an expired
  one: never remove another workspace's.
  They also remove the \`adb reverse\` that an \`android --device\` run added
  for this workspace's Metro port on that phone, using the serial and port the
  run recorded in its workspace state; any other reverse on the phone stays.

A device leaks when a project is abandoned WITHOUT either delete path -- the
sim survives with nothing pointing at it. \`stim gc --dry-run\` (writes
nothing, always safe) reports those; \`gc\` reaps them, and in the same
run drops the dead config ENTRIES those projects left behind and frees their
Metro ports. \`stim gc --dry-run --json\` prints the same report as one payload
(\`guide facts gc\`); show the user its sections before \`gc\`.

Ctrl-C stops pending GC actions and drains verified owned children before exiting
130. Completed actions remain applied. Unverifiable child cleanup keeps its
ownership claims and prints STIM_CLAIM_UNAVAILABLE with a recovery remedy.
With --json, cancellation prints one STIM_CANCELLED payload, or the cleanup
refusal when cleanup cannot be verified.

REMOTE EAS SESSIONS
  \`stim gc\` does not list or stop remote EAS sessions: a gc pass plans the
  same work from any directory, and listing every Expo project's sessions
  would take a network scan per project. It still cleans the local state it
  can prove is stale.

  A fixed ownership record and lock live under ~/.stim/machine/eas,
  independent of STIM_HOME, next to builds.json, the EAS builds that
  remote.easBuildFallback started; the next fallback run of the same EAS
  project cancels those a stopped run left.

THE MIRROR IMAGE: A STALE DEVICE RECORD
  A device deleted out from under a LIVE project (by hand, or by Xcode) leaves
  the opposite problem: the record points at a sim that is not on the machine,
  and \`stim status\` warns about it on every run. \`gc\` reports these under
  "Stale device records", and \`gc\` clears the RECORD -- only the
  record. There is no device left to shut down or delete, so nothing is issued
  at simctl or avdmanager, and the project keeps its entry, its label and its
  Metro port. The next \`ios\` / \`android\` creates a fresh owned device.

  The ledger of devices Stim created (created-devices.json) keeps a
  simulator's UDID after the simulator is deleted outside Stim. \`gc\`
  reports such UDIDs under "Stale device ledger entries" when a complete
  simctl listing, unavailable simulators included, does not show them, and
  \`gc\` forgets them under the ledger lock. If the listing fails,
  nothing is reported or forgotten, and like the device sweep it is skipped
  without a config or under a scoped STIM_HOME. UDIDs are never reused, so a
  forgotten entry cannot belong to a later simulator.

  Android ledger entries are AVD names, and names are reused: another
  STIM_HOME can later create an AVD with the same name. \`gc\` reports an
  AVD name as stale only when \`emulator -list-avds\` answered, the first AVD
  root exists (a missing one may be an unmounted volume), no AVD root holds
  <name>.ini or <name>.avd, and no unfinished setup reserves the name.
  \`gc\` takes that AVD's claim, then re-checks and forgets the name
  under the config and ledger locks, so a setup in progress or an AVD
  recreated since the report keeps its entry. A name reused before \`gc\`
  runs still counts as this home's; run \`gc\` after deleting a Stim AVD by
  hand.

  The machine EAS session ledger (~/.stim/machine/eas/sessions.json) can hold
  entries that no EAS session ever had, such as ids written by a test
  fixture. \`gc\` reports an entry under "Stale EAS ledger entries" only when
  its id is not a UUID AND its workspace root is an absolute path that is
  missing on a mounted volume. A valid id, an existing root, or a root on an
  unmounted volume keeps the entry. \`gc\` re-checks each entry and
  removes it under the ledger lock; it never contacts EAS.

THE ONE CASE GC WILL NOT REAP
  If the config is gone entirely (deleted ~/.stim, or a throwaway
  STIM_HOME), gc cannot tell your stale devices from another config's LIVE
  ones, so it refuses to delete anything. It still NAMES the stim-* devices
  it found, so you can judge. Delete them yourself:
    xcrun simctl delete <udid>
    avdmanager delete avd -n <name>`,
    },
    collector: {
      summary: 'log collector reaping: an unproven collector pid, and why the app on a phone closed',
      body: () => `WHAT ELSE STOP REAPS
  The device-log collectors (\`simctl log stream\` / \`adb logcat\`) that
  \`ios\` / \`android\` attach after launch. They are recorded in
  the global workspace state.json, and nothing outside this workspace can name them,
  so \`stop\` is what stands between a teardown and a log stream that outlives
  the device it was reading. A fresh \`ios\` / \`android\` run replaces the
  previous stream, or shares it when the same device and app use another slot.
  An automatic engine update does not wait for device streams: the new stimd
  restarts simulator and emulator streams and takes over a physical iPhone's
  console, which runs under its own helper process.

  A PHYSICAL IPHONE'S COLLECTOR IS THE SAME PROCESS with one difference: on
  hardware the collector IS the launch. \`devicectl\` connects an app's
  streams only when it is the process that starts the app, so the collector
  runs \`devicectl device process launch --console\` itself rather than
  attaching after the fact. Each physical iPhone launch starts its own console,
  and \`stop\` ends it. Unlike simulator and Android streams, this console has
  no historical launch-log backfill, so launch verification remains unverified
  even when the app starts and the console records output.

  THE APP'S LIFETIME IS BOUND TO THAT COLLECTOR, and this is the one place a
  phone behaves worse than a simulator. \`devicectl device process launch
  --console\` keeps the app attached to the launching process, so anything that
  ends the collector ends the APP ON THE PHONE: \`stop\`, \`gc\`,
  \`worktree remove\`, a fresh \`ios --device\` run stopping its predecessor,
  a crash of its helper process, the host sleeping, or the cable coming out.
  A stimd restart does not: the console runs under that helper, which writes
  device.ndjson itself, and the next stimd takes it over once the old one has
  exited (it waits up to 10 s, then retries every second). Measured: SIGTERM to the
  collector alone terminates the app. The phone has no owned-device registry
  entry. \`stop\` closes the app and releases this workspace's leases.
  Nothing is uninstalled, and the next \`ios --device\` starts it again.

  A sandbox-attached stimd ends with its host command, so Stim refuses a
  physical iPhone launch before installation when that is the active daemon.
  Run \`stim serve\` in a foreground terminal, then retry the launch.

  Unplugging the phone ends devicectl, which ends the collector: it unregisters
  itself and exits either way. A separately held \`device lock\` lease survives
  collector exit until released or expired; \`gc\` can remove its
  expired lease file.
  WHICH record it writes on the way out depends on devicectl's exit code, and
  that code is unverified until someone pulls a cable: a zero exit is
  collector_stopped, a non-zero one is collector_failed, because on hardware
  a non-zero devicectl exit is the only evidence a launch or console failed.
  See \`guide logs\` for what it can and cannot carry.

  Stim checks ownership before signalling a recorded collector. If it cannot
  verify the previous collector, it refuses to replace it: "The previous iOS
  log collector (pid <pid>) cannot be verified" (or Android). Android and
  simulator runs can continue with a warning; a physical iPhone cannot launch
  without its console. Verify whether that pid is still running. Once it has
  stopped, run \`stim stop\` and retry. Stim keeps the unverified record
  until it can confirm the collector is gone.
  A stream whose ownership claim is missing refuses with "The device log stream
  <id> has no verifiable claim"; inspect the stated claim and confirm the stream
  is gone before removing its record. On Windows, a daemon crash or a stream
  that exits on its own can leave a pending child marker: verify the daemon,
  launcher and descendants have stopped, then use the exact marker removal
  command in the refusal and retry.

  A different exact OS start identity proves PID reuse: the recorded collector
  is gone, and the unrelated process is never signalled. A missing, malformed,
  or unreadable identity leaves the record unverified and kept for a retry.
  Wall-clock timestamps and command names are not ownership proof.`,
    },
    memory: {
      summary: 'watchman and Gradle and Kotlin daemon memory in gc, and when gc stops them',
      body: () => `MEMORY
  Every \`gc --dry-run\` reports the long-lived helpers that grow while
  they run: the shared watchman daemon, Gradle daemons and Kotlin compile
  daemons. Each line gives the pid, physical footprint (the measure status
  uses; resident size when the footprint cannot be read), uptime and whether
  it is idle, and a kept one says why. The reclaimable line totals what
  the commands below would free now.

  \`gc\` at high or critical runs the pressure ladder with memory
  treated as under pressure, whose rung 6 stops an unused watchman of 1 GiB
  or more and the idle Gradle and Kotlin daemons, with no local build
  running, including iOS, whatever daemon.mode says. An unreadable macOS
  signal keeps daemons.
  Manual reports never record history.
  Automatic maintenance shares the pressure decision; the ladder's Gradle version cleanup
  remains independent of memory pressure. Their common build checks allow known
  iOS builds that cannot use these daemons:
    stim gc --pressure high
      watchman                    runs \`watchman watch-del\` on each stale root
                                  with no subscription or trigger, then
                                  \`watchman shutdown-server\` only when
                                  \`debug-status\` lists no client but gc's own
                                  call, every root's subscriptions and
                                  triggers were readable and no root has a
                                  trigger; otherwise the daemon is kept and
                                  the report names each client, as the Stim
                                  workspace whose dev server it belongs to
                                  where it can
      Gradle and Kotlin daemons   stops each Gradle daemon its own
                                  \`gradle --status\` reports IDLE, then each
                                  Kotlin compile daemon with no open client
                                  connection once every Gradle daemon is idle

  A stale watch root is one whose directory is gone from a mounted volume, or
  that sits in a linked worktree git pruned while its directory stayed.
  Watchman drops a root itself when its directory is deleted, so stale roots
  are rare. Removing one stops its recrawls but does not shrink the daemon;
  only a restart returns its memory. After a shutdown the next client that
  needs watchman starts it again and re-watches the roots in its state file.
  Every watchman call uses --no-spawn, so gc never starts the daemon.
  Shutting it down under a Metro that uses watchman would break that Metro's
  file watching, which is why any connected client keeps it. A Metro that
  subscribed to watchman is always a connected client (\`debug-status\` lists
  it with its pid and name), a Metro that does not use watchman is not and
  loses nothing, so gc needs no signal for a bundle in flight. Bare React
  Native Metro uses watchman whenever it is installed, but subscribes only
  when it watches files: not when CI is set. Expo SDK 56 and later use it only
  when metro.config.js sets resolver.useWatchman to true. A Metro that lost its
  connection reconnects, but a file changed before it subscribes again is
  never seen, and a Metro whose reconnect fails exits.

  Automatic maintenance shuts down an unused watchman too, by pressure ladder
  rung 6 in the age sweep and under memory pressure: when its footprint is over
  2 GiB, or over 1 GiB while the host is under memory pressure, and the same
  check gc applies finds it unused again right before the shutdown.
  A Stim dev server that started less than 60 seconds ago keeps it, since a
  Metro connects some seconds after it starts. Maintenance removes the stale
  roots first, waits for the daemon to exit (a large one took 3 to 20 seconds;
  it is reported only once its process is gone), and does nothing while
  STIM_HOME is set. A tool outside Stim that kept no connection open and used
  watchman starts it again the same way as a client.

  gc finds a Gradle daemon's Gradle user home from the daemon log it holds
  open (lsof), and asks the daemon's own distribution for its status with
  that home and the daemon's Java. When every daemon that status lists for a
  home and version is idle, gc runs that distribution's \`gradle --stop\`;
  otherwise it sends SIGTERM to each idle daemon, after checking the pid still
  has the same start time. A build that picks a daemon between gc's last
  check and the stop fails and must be run again, so gc re-checks the build
  locks and the daemon's status right before each stop. Manual daemon GC also
  rechecks pressure, current settings and all build locks and slots, including
  iOS, before each stop. A build can still begin after the final check.
  The common disk and maintenance path keeps its Android or unknown-build gate.
  stim-server stops the daemons of
  offloaded builds (\`guide settings\`), so
  while it runs gc keeps those. A daemon whose home, distribution or status cannot be read is
  kept. Gradle stops an idle daemon itself after 3 hours and Kotlin after 2
  hours by default.

  With STIM_HOME set, gc skips them: they are machine-global.
  \`stim doctor\` notes a watchman footprint over 2 GiB.

  A checkout that holds its linked worktrees inside it, such as
  .worktrees/<name>, makes a watchman root there crawl every worktree's files,
  node_modules and build output. \`stim doctor\` reports each such checkout
  whose .watchmanconfig ignore_dirs does not exclude them, as
  ${WATCHMAN_NESTED_WORKTREES}, and says when watchman watches it now.
  \`stim doctor --fix\` merges the worktrees' shared parent (.worktrees) when
  git tracks nothing in it, otherwise each worktree path, into that
  checkout's .watchmanconfig and keeps every other key; it refuses a file
  that is not a JSON object or whose ignore_dirs is not an array. Watchman
  matches entries literally: \`.worktrees/\` or \`./.worktrees\` ignores
  nothing. Commit the file. Watchman reads ignore_dirs only from a root's
  .watchmanconfig, never from a global config, and only when it adds the
  root, so an existing root needs \`watchman watch-del <root>\` before the
  ignore applies. Doctor never runs watch-del or shutdown-server; a watch-del
  plus a watchman restart frees the memory now.

  On macOS each stimd that launchd starts leaves a job named
  dev.stim.stimd.<hash>.<id> in the login domain. \`stim doctor\` notes
  stopped ones whose STIM_HOME folder is gone, and \`stim doctor --fix\`
  removes them, as does the next launchd-started stimd. A running job and a
  job whose home exists are kept, and so is one whose home is under /Volumes,
  unreadable or behind a broken symlink. A home on a share mounted elsewhere
  (SMB or NFS at ~/mnt/x) reads as gone while unmounted and its stopped job is
  removed; each stimd start registers a new job, so nothing is lost.`,
    },
    disk: {
      summary:
        'disk usage, workspace build outputs, logs and device recordings, AVD and build-log sizes, the data partition, trimming the shared caches',
      body: () => `DISK
  Logs, state, pidfiles and Xcode DerivedData are under the global workspace
  directory, and \`worktree remove\` reclaims them. \`gc\` clears
  stopped workspace outputs after 2 idle hours at high or 2 minutes at critical,
  and, at every level, those of every
  workspace over its cap or past the age sweep that is not building and did
  not run a native command in the
  last 15 minutes (WORKSPACE BUILD OUTPUTS below). Gradle retains its normal
  project build directories while sharing task outputs through its build cache.
  Final STIM_LOW_DISK refusals record the command, code, run ID and timestamp
  in STIM_HOME/logs/low-disk.ndjson (rotated to .1), even with debug logging off.

  Android AVDs normally live under ~/.android/avd, and a booted owned AVD can
  use several GB. \`worktree remove\` parks the workspace's owned AVD with its
  user data and snapshots kept, or deletes it when the pool is off or full;
  \`gc\` at high or critical deletes parked AVDs;
  plain \`stop\` only shuts it down for reuse. Stim uses Android's default Quick Boot
  unless displayless Linux requires software rendering, where snapshots are
  disabled. The first boot and a boot after the emulator, system image, or AVD
  settings change are cold, while later supported boots load the one automatic
  snapshot saved on exit. \`stop\` waits for the emulator process and, when
  enabled, the snapshot save to finish. An emulator that ignores \`adb emu
  kill\` or is unreachable over adb is signalled once its identity is verified;
  one that still runs fails the teardown and keeps its record (see \`stim guide
  errors teardown\`).
  New owned AVDs default to an 8 GiB data partition, though project settings can
  change it. When enabled, Quick Boot keeps one automatic snapshot until the AVD is
  wiped or deleted.
  \`gc\` prints the on-disk size beside an orphaned or stale owned Android AVD
  when its content directory can be read, and beside an orphaned or stale
  owned simulator the data size simctl reports for it.

  So are the logs, and one of them is not small: build-ios.ndjson /
  build-android.ndjson hold the whole xcodebuild or gradle transcript at debug
  level, which for a cold build is tens of megabytes (74 MB measured on one
  first iOS build of a real app). They are worth that -- a build that fails at
  minute nine is unreadable any other way -- and they are per workspace, not
  global, so \`worktree remove\` reclaims them along with everything else in
  the global workspace directory. Each build starts its transcript file over, so the log
  holds one run and a workspace you keep building in does not accumulate them.
  A failed build also leaves a copy of its transcript (<log>.failed) that the
  next failed build replaces; \`gc\` does not trim it, \`worktree remove\` does.

  Simulators are large and live in the CoreSimulator device set, not in your
  project. If the disk is filling up, Stim's own devices are usually not the
  bulk of it -- Apple's default simulators and runtimes in use are. gc deletes
  the runtimes no simulator uses. Useful:
    xcrun simctl delete unavailable     # yours to run: deletes every unavailable
                                        # simulator, user-created ones included;
                                        # Stim never runs it
    xcrun simctl list devices           # see everything
    stim gc --dry-run                 # report dead entries, orphans, caches
  Xcode recreates default simulators on demand, so deleting them is safe.

New owned Android AVDs use an 8 GiB data partition by default. This leaves room
for repeated app installs while capping userdata growth below the 10 GiB
setting measured on the selected API 36 profile. Set
\`android.dataPartitionSizeGb\` to a whole number from 6 through 16384 when a
project needs another size. Android userdata grows but does not shrink, so the
setting applies only to a newly created AVD; recreate the environment to adopt
a changed value.

WORKSPACE BUILD OUTPUTS
  Each workspace directory holds derived-data/, gradle-build/, plugin-build/, android-cas/,
  cache-provider/, js-swap-tmp/, macos/build, the staged macos/<Product>.app and macos/staging-*
  leftovers. With storage.dir set, new output of all but the last two is in
  the workspace's folder there, and the rules below cover both places. The project's own android/app/build, android/build,
  android/.gradle, .build, the CMake directories android/.cxx and
  android/<module>/.cxx, the build/ and .cxx of a Gradle module (a folder
  with build.gradle[.kts]) in the app or its android/, a .dd directory laid
  out as Xcode DerivedData (a Build/ directory beside ModuleCache.noindex or
  Logs/), DerivedData in the build/ beside an Xcode project (root or ios/),
  a Next.js .next (kept while a process works in its app), and an Exact
  app's Cargo target/ (beside its exact.mjs; or any target/ directly in the checkout with Cargo's CACHEDIR.TAG; kept while
  another process, such as a shell or an exact.mjs command, runs from or
  works in the app, and on Windows, where processes cannot be listed) count
  with them, and so do the folders worktree.outputs in the main checkout's
  .stim.json names (no link in the path, no node_modules, Pods, Cargo target/ or
  .git in or above it; kept while a process works in the checkout),
  when git ignores every file in the directory and tracks none; one that
  fails that check, or is not in a
  git checkout, stays, and \`gc\` prints why when the check fails
  between the report and the deletion. ios/build itself stays, only the
  entries xcodebuild writes in it go: React Native's pod install writes
  podspec facades and codegen output there that only pod install recreates. \`gc --dry-run\` reports them as one
  detected cache, "Workspace build outputs", with a per-workspace size, last
  use and verdict. An acting \`gc\` clears them once the outputs of all
  workspaces together pass maintenance.workspaceOutputsMaxGb, until they are
  under 80% of it, or for a workspace unused for maintenance.olderThanDays,
  for a workspace idle for idle.dormantDays (1) at every level (the
  stim-daemon too, hourly), and through the
  pressure ladder at high or critical: for a workspace with
  nothing running idle 2 hours at high or 2 minutes at critical, and, on a volume
  short of disk, in the idle stage of a running one. The idle stage at
  idle.minutes (at most 15 at critical disk), or 2 minutes under memory
  pressure, deletes none otherwise.
  It prints the bytes freed per category.
  Idle idle.dormantDays, a Cargo target/ goes but its keypairs (\`stim
  guide cleanup gc\`); an Exact app's goes through Exact's own cleaner
  (scripts/sweep.mjs clean), which keeps its records, or stays when the
  app's Exact checkout has none.
  A workspace whose worktree is locked with git worktree lock is never
  lightened: not its outputs, not its project's build directories, at any
  disk pressure level, including the age sweep and the pressure ladder, and gc and
  the maintenance log name the lock. The outputs also stay when git lists
  nothing for a project inside a git checkout (code lock-unknown). A
  running dev server, a booted or hosted simulator or emulator and a managed
  tunnel no longer keep them. They stay while the workspace is building (its
  native-run.lock is held, a live or unresolvable build lock or slot names
  it, or its build claim is live), while its macOS app or build runs or cannot
  be verified, and for 15 minutes after its last ios, android or macos run,
  cache hits included, as recorded in state.json's build records. Dev server
  starts, reloads and logs do not count as a native run. The shared build
  cache, the Xcode compilation cache, the Gradle caches and the Metro cache
  are never touched here; the age sweep keeps a workspace whose last use is
  unknown. macos/ itself,
  macos/runtime.lock and its claim set, workspace.json, state.json, logs/,
  other macOS files, locks and device records stay. The workspace keeps its
  devices, ports and running dev server. A running, building, unverified or hosted macOS app
  keeps its workspace untouched.
  Last use is the newest of the lastUsedAt that start, ios, android, reload,
  logs and worktree warm record in state.json, lastBuild.startedAt,
  supervisor.startedAt and the mtimes under logs/, so a dev server that keeps
  logging keeps its workspace in use.
  A workspace with none of those was last used when its workspace.json was
  written, which happens once, when the workspace is created; only a
  workspace with no readable workspace.json has an unknown last use. The
  same time decides the age sweep and automatic device
  deletion, and a workspace whose last use is unknown keeps its device.
  The next build of an unchanged app installs from the shared build cache.
  After a native change the Xcode compilation cache speeds the rebuild, but on
  React Native 0.86 Swift does not use it (explicit modules are off), so that
  build recompiles Swift. The next \`stim macos\` rebuilds its scratch from
  nothing (a full Swift build) and restages the app.

WORKTREE DEPENDENCIES
  A linked worktree that has a Stim workspace loses its node_modules and
  ios/Pods, at the root or a project root, never the source checkout's, in
  one way: the dormant reduction at every level once its workspace has been
  idle for idle.dormantDays (1 day). A worktree
  locked with git worktree lock keeps them always, so a rollback checkout
  stays runnable. Otherwise a worktree keeps them while it is in use (its
  dev server runs, a native run or build holds it), while it was used within
  the stage's idle time (a git index, HEAD or reflog write, a Stim state or
  log write, or a write at the top of the directory), while git tracks a file in them, while a stim service
  or the stim on PATH runs from it, while a live process has its command
  line or working directory in it, while it holds under 256 MB of its own
  (private) bytes (a copy-on-write clone frees almost nothing), while a
  maintenance.keep pin holds it, and when the running processes cannot be
  listed (always on Windows). It also keeps them when \`stim worktree warm\`
  could not put the same thing back: warm would not copy that directory from
  the source checkout (it is missing there, excluded by .worktreeexclude or
  worktree.exclude, or inside a larger ignored directory such as a wholly
  ignored ios/), the worktree's lockfile (or ios/Podfile.lock for Pods)
  differs from the source checkout's, or the source checkout's own copy was
  not installed from its lockfile. Only a real directory inside the checkout
  whose files git ignores, reached through no link, is deleted. gc records what it deleted in the
  workspace's lightened.json; the next \`stim start\`, \`stim ios\` or
  \`stim android\` there runs \`stim worktree warm\` first to restore it, and
  refuses with STIM_DEPS_FAILED, keeping the record, when those checks no
  longer pass, when warm fails, or when it leaves a directory missing; the
  remedy asks for an install. A
  deletion that stopped part-way is finished before the warm. Other commands, such as a test run, find the directory missing
  until then. .pnpm-store stays: it is all clones and frees nothing.

WORKSPACE LOGS
  \`gc --dry-run\` reports the size of each workspace's logs/ (the workspaceLogs
  section of \`gc --dry-run --json\`). metro.ndjson, client.ndjson and device.ndjson and
  their .1 generations rotate at 8 MiB (\`guide logs\`), but a file written by
  a Stim version before the cap can be hundreds of MB. \`gc\` trims
  each of those six files that is over 16 MiB to its newest 8 MiB, cut at a
  record boundary; a file just past 8 MiB is normal rotation and stays.
  It skips a workspace that is in use (a
  dev server, a native run, a build or a held tunnel) or that has a device
  log collector recorded; \`stim stop\`
  stops the collector. Build transcripts keep the whole run and are never
  trimmed, and nothing else under logs/ is touched.

DEVICE RECORDINGS
  stim-server records owned simulators, emulators and the Stim-owned Chrome
  page while an automation tool drives them or a paired client watches them,
  into recordings/ in the workspace directory (\`guide settings\`). It keeps
  the last 15 minutes of recorded footage per device; idle time and time after
  \`stim stop\` age nothing out, so \`stop\` ends recording and the footage
  stays replayable. Across every workspace of this Stim home it keeps at most
  1 GiB, deleting the oldest footage first. Recordings are deleted by:

    stim worktree remove          that workspace's recordings, with its
                                  workspace directory
    stim gc                       the recordings of dead or orphaned
                                  workspaces, with their workspace directory;
                                  a workspace whose project root cannot be
                                  proven gone keeps them
    stim gc --pressure critical   also every device recording not being
                                  written, except those of workspaces
                                  pinned with maintenance.keep or in use
    recording.enabled false       the recordings of each workspace it turns off

  \`gc --dry-run\` lists them in the recordings section of \`gc --dry-run --json\` with each
  workspace's bytes, what a delete would remove (deleteBytes), and why the rest
  stays.

SHARED BUILD CACHES
  The caches that make a second workspace fast are alive by design and, with
  one exception, not touched by \`gc\` below critical, apart from trimming over
  their caps. The exception is the
  Swift compilation cache (the Xcode CAS under $STIM_HOME/compilation-cache.noindex):
  once it is over caches.swiftCompilationCacheMaxGb (default 0, no cap), \`gc\`
  empties it whole, since age trimming would corrupt its
  index. It is kept, with the build named, while an iOS build holds its shared
  claim or that claim is unresolved. Every \`gc --dry-run\` reports them
  anyway, each row tagged (registered) or (detected), with its size:
    stim gc --dry-run                  # report, caches included
    stim gc --pressure high            # trim Build and Metro caches to half their caps
    stim gc --pressure critical        # empty every shared cache Stim registered,
                                         # index-backed ones (the Xcode CAS) included
  $STIM_HOME/ccache.noindex (default ~/.stim/ccache.noindex) holds the Android C++ objects
  \`stim android\` compiles through ccache. ccache keeps it under CCACHE_MAXSIZE
  on its own, so \`gc\` reports its size and leaves it alone below critical,
  where it empties it whole like the Xcode CAS. That
  bound is Stim's: it sets CCACHE_MAXSIZE on the Gradle run, which wins over
  a max_size written into the cache directory's own ccache.conf.

  The folders Stim fills with churn end in .noindex, which keeps macOS
  Spotlight out of them: metro-cache.noindex, compilation-cache.noindex and
  ccache.noindex, and agent-device.noindex in each workspace. A home that
  still has the old names keeps using them until stimd renames each folder
  (daemon.mode on), once no build, dev server or agent-device daemon holds
  it. An old folder left beside its new name stays, and gc measures and
  trims it like the cache.
  A path that caches.metroCache, STIM_METRO_CACHE, storage.dir or
  server.workerRoot names never moves; set server.workerRoot to a *.noindex path to keep
  worker checkouts out of Spotlight.

  The Gradle build cache under GRADLE_USER_HOME (default ~/.gradle) is
  report-only as a registered cache because every Gradle build shares it:
  no level prunes or empties it there. Only rung 9 removes it,
  at critical, with Gradle's other version-independent caches, while no
  Gradle process and no Stim build runs, and never from a home STIM_HOME
  scopes.

  A cache directory that \`gc\` cannot list while trimming (EACCES,
  EPERM or ELOOP, for example) is a failed trim, not an empty one: the run
  prints "N entries in <dir> could not be read or removed", records the cache
  as failed and exits 1. Fix the directory's permissions and run it again. A
  directory that is missing or is not a directory is not a failure.

  Trim rather than empty. Emptying costs the next build in every project the
  time the cache was saving.`,
    },
  },
};

export default cleanup;
