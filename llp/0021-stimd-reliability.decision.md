# LLP 0021: stimd records every exit and detects crash loops

**Type:** Decision
**Status:** Active
**Systems:** Stimd, Engine, Claims
**Author:** Janic Duplessis / Claude
**Date:** 2026-11-12
**Related:** LLP 0001, LLP 0007, LLP 0015

## Every exit leaves a record

A stimd that ends leaves a reason in `daemon/daemon.ndjson`. A signal (SIGTERM,
SIGINT, and on the detached path SIGHUP) is a clean, logged shutdown. An uncaught
exception, or an unhandled rejection, which Node routes to the same handler, is
written to the log with its stack (bounded to 8000 characters) before the exit. A
second signal during a shutdown logs once and forces a logged exit after 5 s; it
is never a silent default kill. A forced exit, after a second signal or when an
attached stimd's shutdown outlasts its wait, writes its boot record and then sends
itself SIGKILL, so it ends on that signal rather than exit code 1. Reason:
`process.exit` joins worker threads, and a worker whose filesystem request waits
on a libuv thread that never returns, such as a hung directory open, never joins.
A stimd that cannot record its own end (SIGKILL,
out of memory, a native abort) is recorded by the next stimd: a dead holder of the
stimd claim whose details lack `kept` is logged as `stimd_predecessor_lost` with
its pid, build, start time and last tick, and its boot counts as abnormal. A stimd
that leaves its claim on purpose (an abnormal exit, an unverified child, a crash
hold) marks the claim `kept`. A holder that died in an earlier system boot is not
counted, and neither is one whose boot id cannot be compared with this process's,
because a reboot or a logout is not a crash. Reason: these exits wrote nothing, so a
crash loop made of them was invisible to the hold and to a person reading the log.

## The crash hold keeps its history

The abnormal boots of this home live in `run/stimd-boots.json`, written by stimd
under a directory lock and read through core, not in the stimd claim. A clean exit
in between does not erase them, and a startup failure after the claim is taken (a
detached boot only) is counted. Reasons kept in the file are bounded to 500
characters; the stack an uncaught exception writes to `daemon.ndjson` to 8000.

## Every abnormal boot has a cause

Each abnormal boot carries a cause, and only some can blame a build.

- `engine`: an uncaught exception, a non-zero exit, a failBackground, or a tick that
  threw for a reason below. Three of them in the last 10 minutes hold the next
  start; on a store engine they roll the engine back and mark the build bad.
- `home`: a fault of the Stim home, with what to fix: a `config.json` that does not
  parse, or ENOSPC, EDQUOT, EACCES, EPERM, EROFS, EISDIR or ENOTDIR on a path inside the
  home (compared by real path at a path separator, so `~/.stim-agent` is not inside
  `~/.stim`). The remedy names that path, and so the volume to free. These boots count
  toward the three that hold, but never toward a rollback: the build is not marked
  bad and stimd stops naming the file or the disk. ENOSPC outside the home blames the
  build.
- `unknown`: the predecessor died with no record (SIGKILL, out of memory, a logout,
  a harness killing the process group) or was force-exited after a second signal.
  Nothing says the build is to blame, so these are logged and shown, never roll back
  and never mark a build bad. As a loop guard five of them in 10 minutes hold the
  next start, with a remedy that says stimd was killed or ran out of memory, cause
  unknown. A logout that kills a stimd within its boot session cannot be told from a
  kill and is `unknown` too.
- A refusal is no crash and is not recorded: a claim another stimd holds, the
  engine-follow claim error, an engine switch, the socket directory or "another
  process answers" refusals, a socket EACCES or EPERM outside the home, a sandbox
  denial. They log `startup_refused` and count toward nothing.

Two consequences, chosen by the coordinating session and the reviews, not the
maintainer. The counter of `engine` and `home` boots and the counter of `unknown`
boots are independent: two `engine` boots and three `unknown` ones hold nothing. A
silent death of the engine itself (a native crash, an out-of-memory kill caused by a
leak) is `unknown`, so it stops a restart loop after five but never rolls the engine
back or marks the build bad.

A full home may be unable to record the boot. The write never throws; such a loop is
then visible only through the log writer's line on stderr.

The hold stops automatic detached restarts for every build and launch mode. On a
store engine with three `engine` boots the engine goes back; otherwise stimd exits
without starting, and a command that needs it falls back to the attached host as
when a detached start fails, printing one line that names the hold and its remedy. An
attached stimd is never refused by the hold. `stim doctor --fix` clears the hold by
removing the boots file, as a person's `rm` does, and the remedy names it first; no
new flag. It clears the hold only after its repairs and report completed, so an
unreadable config leaves the hold in place. `stim status`, `status --json` (`crashHold`, `abnormalExits` with their
cause, additive) and `stim doctor` show the hold and the last abnormal exits.

Rules for what supervises stimd (an OS job restarts it on any exit but 0):

- A stimd that stops because of the hold exits with code 0, so a supervised job stays
  down; so does every clean exit. Every abnormal shutdown, detached or attached, exits
  1, a tick failure and a failBackground included. Code 75 is reserved for a
  shutdown watchdog.
- Every abnormal boot carries a free-text `reason`, and `recordAbnormalBoot(boot,
reason, cause)` is the call a later watchdog self-kill or forced replacement of a
  stimd that does not answer uses to record its boot.
- Silent exits count through `stimd_predecessor_lost`, as `unknown`. On Windows the
  boot id cannot be compared, so silent exits are not counted there.

## A shutdown has a deadline

A stimd that has begun to shut down exits within 10 minutes of awake time. If its
shutdown has not finished by then, it logs `daemon_shutdown_timeout` with the parts it still
waits on (the tick, the maintenance pass, the dependency scan, Metro and tunnel
children, the net thread and device logs, the worker threads) and makes a forced
exit, as after a second signal: it records its boot and sends itself SIGKILL. A
stimd that already kept its claims for unverified cleanup records no boot there,
and its claims stay as that rule leaves them, so the next stimd takes the home
over as after any dead holder. A forced exit during an engine switch, before the
shutdown's cleanup settled, also logs `successor_missing` and writes the marker
below, since no successor was started. The boot carries cause `engine`, as for
the attached shutdown watchdog. Reason: a shutdown waited 5.7 hours on work that
never settled (#5981), holding the home's claim while a new stimd started and was
refused every minute; nothing ended it but a person's signal. The deadline covers
the slow parts of a normal shutdown: the net thread's 15 s stop, a report's 35 s
cleanup, a cancelled child's exit, and a cache trim, which checks for the cancel
between entries but sizes and removes one entry at a time.

One wait outlasts it on purpose: while this stimd's engine switch runs, the
forced exit waits for it, then gives the shutdown 10 more minutes. The selector
child holds the store's `.lock.sock` and `.flip.sock` through this process, and
killing the process would free both while the selector still migrates a home or
collects the store. The selector has its own 10-minute timeout.

After the shutdown has settled, before the process exits, stimd terminates each
worker thread it started and waits up to 30 seconds for them to exit, then logs
`daemon_shutdown_timeout` and sends itself SIGKILL. `process.exit` joins worker
threads, and a worker blocked in a system call that does not return, such as a
hung `open()`, or whose teardown waits on such a request in the libuv pool,
never exits, so without the bound it would keep the process alive. By this point
the claims are released or kept, every worker was told to stop, and the net
thread had its 15 s stop, so the wait only lets workers close their handles.
A worker started during that wait is terminated too, and the net thread gets no
new status worker once its stop has begun.

With its workers ended, stimd replaces itself through `process.execve` with a
shell that exits with its code, rather than calling `process.exit`, which joins
the libuv pool threads and so waits on a main-thread read that never returns, with
no timer left to end it. A Node without `process.execve` sends SIGKILL instead when
a bounded read is still pending. Reason: a service stimd logged `successor_job`,
then stayed alive for over an hour with its port closed, and its job could not
start the next one (#7723). `stim serve` and the other commands do the same only
while a bounded read is pending.
A service stimd's job starts the next stimd only once this process exits, so
this wait is time the machine has no server. Reason: from 2026-12-14 two
build Macs paid the full 10 minutes this wait used to allow at every engine
switch (#7431), while switches whose workers exited took under a second. The
bound is not a watchdog: it never ends a stimd that has not finished shutting
down. A worker killed with the process leaves its child processes running; the
status worker ends its adb and simctl children before it confirms its stop, so
only a worker that never confirmed leaves one.

Each of these limits counts awake time: libuv's timers on macOS read
`mach_continuous_time`, which advances during sleep, so a plain timer armed
before a sleep fires on wake, before the cleanup it waits for has had a turn.
stimd adds the time between 5 s steps instead, and a gap over 60 s counts as
nothing, so counting resumes from the wake. A main thread stalled for over 60 s
between steps is not counted either; a watchdog off the main thread is #5995.

Limit: these timers run on stimd's main thread. A main thread blocked in a
synchronous call, such as a recursive `rmSync`, runs none of them.

## A step that runs long is named

A step of a tick or of the maintenance pass that runs 10 minutes logs
`daemon_step_running` with its name every 10 minutes until it ends, so a step
that never ends is named in the log. While `daemon.mode` is off and stimd stays
up only for work it still serves, each pass of its loop logs `daemon_tick_off`.
These records only log: nothing ends stimd for a slow step. Timers on macOS
count time asleep, so a bound on a step would fire on wake after a long sleep;
a stall bound needs a watchdog off the main thread that tells sleep from a
stall (#5995). Reason: in #5981 the ticks stopped without a record for 3.5
hours while the net thread went on serving, and the log did not say where.

The deadline, the waits past it and the 10-minute records were chosen by the
implementing lane of #5981 and its coordinating session, not the maintainer;
the 30-second worker bound by the implementing lane of #7431.
The forced exit ends on SIGKILL, not code 75, for the reason under "Every exit
leaves a record".

## The thread pool is woken every 5 minutes on macOS

On macOS, every 5 minutes, stimd posts one short `crypto.pbkdf2` job per libuv
pool worker in one synchronous turn. Each job runs far longer than the posting
loop, so every worker, including one that has stayed parked, takes one job and
parks again at the current generation. A burst that has not ended skips the
next ones; when 2 checks pass with no job of it ending, it logs
`daemon_pool_stuck` once with the evidence (`completed`, the jobs of the burst that ended, and `pending`, the
main thread's queued request types). Checks are counted rather than timed, so a
sleep does not read as a stuck pool. Reason: the best-supported cause of a stimd
that showed every filesystem and DNS request waiting for 20 hours while its
timers and sockets ran (#6913) is a Darwin condition-variable defect, in which a
pool worker that stays parked while the others go through 2^23 waits can no
longer be signalled, and then no signal reaches any worker
([libuv#5280](https://github.com/libuv/libuv/issues/5280)). Upstream has not
fully explained or fixed it. A plain Node `fs.promises.stat` loop wedged the
same way on the same machine and Node build, and that hung process's condition
variable showed the counters the upstream report predicts; the stimd's own
counters were never read. A burst of compute jobs needs no release step: the
jobs end on their own, so nothing has to be undone at stop or exit. The burst and job size were initially chosen by the implementing lane of #6913,
not the maintainer, and it stays until libuv or macOS fixes the defect. On
2026-12-09 the maintainer decided on [#7146](https://github.com/appandflow/stim/issues/7146)
to keep 200,000 PBKDF2 iterations, run the burst every 5 minutes instead of
every minute, and preserve the 10-minute detection window with 2 checks; the
5-minute interval and 2-check count come from that decision. The burst
cannot unwedge a pool: once the counters are equal no signal reaches the
kernel, and the burst stays queued with the rest of the pool's work.

## A wedged thread pool restarts stimd

When 2 checks pass with no job of an open burst ending (10 awake minutes,
and at least 9 minutes of awake time counted by a heartbeat that ignores gaps
over 2 seconds since the burst was posted or a job of it ended, so sleep and
checks that fire back to back do not add up), a detached stimd
restarts itself. The pool is shared by every thread of the process and a queued
job goes to the first worker that frees, so no job ending in that time means no
worker took any work. A pool that is only busy keeps ending jobs, and each end
starts the count again. Every worker blocked in a
system call that never returns (#5909) cannot be told apart from a wedge and is
restarted the same way. After `daemon_pool_stuck` it logs `daemon_pool_restart`
(who starts the next stimd, the Metro roots that end with it, whether the net
thread ran), records the boot as abnormal with cause `unknown` and the reason
`restarted for a wedged libuv thread pool`, starts a stimd with the arguments a
handover passes, and ends with SIGKILL, as a forced exit does: every step is
a synchronous call or a spawn, because `process.exit` would wait to join the
pool threads. Under a service unit, or when a service job waits on it, it does
not start one and the unit restarts it. The old stimd holds the claim until it
dies, so it cannot wait for the new one to bind: a new stimd that exits before
binding leaves no `successor_missing` record, and the next command starts one. The
new stimd takes the claims as after any killed stimd. Metro and tunnel
children run in their own process groups and are adopted by the new stimd;
work of the net thread (served builds, shares, hosted devices) ends, and its
clients see a closed connection. A stimd restarts itself for a wedged pool at
most once an hour across this home: when the boots record such a restart in the
last hour it logs `daemon_pool_restart_held` once, stays up, and restarts at the
first check after that hour if no job has ended by then. It waits while the
engine selector runs, because the selector's store locks belong to this
process, and does nothing, without a log, once a shutdown or handover has begun. Only a stimd
that is its process's whole job restarts itself: an attached stimd ends with
its client, and one inside a foreground `stim serve` ends with that command, so
both log `daemon_pool_restart_held` instead. As an `unknown` exit, a restart never blames
the build. The crash hold counts only boots that started in the last 10
minutes, and a stimd is up longer than that before it can find a wedge, so a
pool restart never counts toward the five unknown deaths that hold stimd; the
hour between restarts is what limits them. This is a narrow exception to "A
watchdog or replacement stays undecided" and to #5774 leaving the end of a
stuck stimd to the maintainer: it applies only to a pool detected as wedged.

Maintainer decision: "I think I would prefer restarting stimd if we detect issue like this", 2026-12-04.
[Issue #6913](https://github.com/appandflow/stim/issues/6913#issuecomment-7425257443).
The implementing lane of #6913 chose the detection rule, the hour between
restarts, the `unknown` cause and the attached stimd staying up; none of these
is the maintainer's wording. The 5-minute interval and 2 checks were chosen by
the maintainer's 2026-12-09 decision on [#7146](https://github.com/appandflow/stim/issues/7146).

## A handover with no successor

When a stimd hands the home over and its successor does not bind within 10 s, or the
relaunch is skipped because cleanup was not verified, it logs `successor_missing`
with the reason and writes `run/successor-missing.json`. A client that was refused
by the old stimd and finds the marker with no stimd running starts one at once
instead of waiting out the handover wait. The next stimd removes the marker. A service unit's stimd that hands the home to its unit's job starts no successor and writes neither, unless a forced exit ends its shutdown; it logs `successor_job` instead (LLP 0009, Service and engine updates). A stimd that exits once idle because a service unit's job takes the home back starts no successor and writes no marker; it logs `service_restart`. The
Desktop poll already starts a stimd when `run/stimd.json` is missing, so it needs no
marker.

## A stimd whose build left the disk

A stimd hands the home over at idle only to a client of the build its own
installation now holds. When its `dist` directory is gone, as after an npx cache
or a checkout's build output is deleted, no stim can run that build again, so no
command could ever match it. The first client of another build that it refuses
makes it leave the home: once the commands it serves end and no network listener
runs (a listener's settings would not reach the successor), it shuts down without
starting a successor, logs `successor_missing` at info level and writes
`run/successor-missing.json`, so the waiting client starts a stimd of its own
build. It cannot start the successor itself because its own CLI entry is gone. A
`dist` that is back before then, as after a rebuild that cleans it first, cancels
the handover.

## A shared stimd is not stopped for one command

A stimd serves every workspace in its Stim home, and stopping it ends their
builds and shares. The STIM_DAEMON_UNAVAILABLE remedy for a stimd of another
build never tells the agent to stop or kill it. The refusal carries the CLI entry
of the stimd's build while that entry still holds the stimd's build, and the
remedy names `node <entry>` when that file exists, so the agent can run its
command with the matching build. Otherwise it names the
build or version, and says to ask the user to stop that stimd once no other
command uses it. An overnight run with six agents in one home showed the cost: an
agent that followed a printed `kill <pid>` ended another agent's `stim android`.

## A stimd that does not answer is reported

`stim status` and `stim doctor` send a stimd that holds the daemon claim a probe
frame, `{kind: "probe"}`, and wait 3 s for any reply, connecting again while the
socket refuses or is missing. stimd answers it with `{op: "probe", pid, build}`
and closes the connection. That path runs before the client checks: it sets no
contact time, so a probed stimd still exits when idle, notes no client build, so a
probe never starts a handover, and logs nothing. The accept-time engine check
still runs for every connection; it depends only on stimd's own state and the
engine on disk, so a probe only brings it forward. A stimd that predates the
frame answers `unknown-kind`, which also counts as a reply. A stimd that is
shutting down closes the connection with no reply and has already removed its
socket file, so the probe reports it as not answering with the file missing.

Without a reply the commands say so with the pid, the wait and the age of the last
tick (`daemon.unanswered` in `--json`, the finding `stimd-not-answering`, a cost).
The wording is an observation, never "dead" or "hung": event-loop stalls of up to
85 s were measured while awake. The result belongs to the stimd it was taken
against: it is dropped when the claim holder changed during the probe, and never
joined to a status that names another pid. The probe starts no stimd, writes no
claim, signals nothing and replaces nothing. With an unanswered probe and a last
tick older than three intervals, status and doctor tell the reader to run
`stim status` again after a few minutes and, only if it still does not answer, to
end the pid with `kill -9 <pid>` (`taskkill /PID <pid> /F` on Windows). A new
stimd then takes over the claims: the next stim start, ios or android starts it,
or the stimd's service unit restarts it when the live claim names a unit. SIGKILL
is used because SIGTERM stays pending on a stopped or blocked stimd. Off Windows
the killed stimd leaves an `unknown` abnormal boot; Windows records none.
A watchdog or replacement stays undecided.

Maintainer decision: "sure", 2026-11-24, answering "add a line to status and doctor naming a stuck stimd's pid and the command to end it".
[Issue #6241](https://github.com/appandflow/stim/issues/6241#issuecomment-7140831800).

Limit: a stimd that predates the probe frame cannot be told from a live one by its
pid, so the claim's pid stands, and its `unknown-kind` reply is the only evidence
that it answers.

`status --watch` and the stim-server status worker probe in the background, at most
every 10 s, and never wait for it: the first paint and each refresh come first, and
a silent stimd adds one more line when the 3 s end. `status` and `doctor` run the
probe beside the rest of their read, so a healthy stimd adds no measurable time and
a silent one adds the 3 s. Through the `status --json` shortcut that asks stimd
first, which already waits 5 s, a silent stimd takes about 8 s.

## Status snapshots respect the caller's agent-device override

stimd keeps `STIM_AGENT_DEVICE_BIN` from the command that starts it for its
lifetime. `stim status --json` reads in the caller when its value is relative or
differs from stimd's, including when only one side has it set. Otherwise a
snapshot could report installation using the wrong binary path. Changing the
override takes effect in the caller without restarting the shared daemon. The
kept value also applies to stimd's own agent-device lookups for every workspace,
such as device cleanup; when the named path does not exist, lookups fall back
to the fixed folders (`~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin`)
and then `PATH`, in stimd and in the CLI alike.

Without that override, local commands and stimd read `agentDeviceBin` for
each workspace. A workspace setting overrides the app's committed `.stim.json`.
Both anchor relative paths at the app directory, so linked checkouts use
their own dependencies. A missing or unusable configured executable never
selects another install. If cleanup cannot read the checkout, it still has
the machine lookup. Hosted execution on another machine never reads the
client's setting.

Maintainer decision: "Yes", 2026-12-24, in reply to "Should `stim.json` be able to set the agent-device path?", [#7608](https://github.com/appandflow/stim/issues/7608).
The implementer chose the key and the two app-scoped layers.

The decision to keep the override is recorded in [#7204](https://github.com/appandflow/stim/issues/7204).
The fallback when a named path is missing is a decision of 2026-12-09,
recorded in [#7219](https://github.com/appandflow/stim/issues/7219).

## A stimd started inside Codex's sandbox is named

A command that Codex confines cannot bootstrap a launchd job, so the stimd it
starts runs as its direct child, inside the sandbox, and keeps serving the home
after the command ends. Every later command and workspace then inherits the
sandbox's limits: simctl loses CoreSimulatorService, and a Metro it starts can
hit EMFILE. Codex marks a confined command with `CODEX_SANDBOX`; stimd keeps that
variable, records `sandbox: "codex"` in its daemon claim and its
`daemon_started` line, and drops it when launchd started it. `stim status`,
`stim doctor` and the commands that start that stimd or wait for it then name
the sandbox, and a
failed simulator listing says the process runs inside it. The remedy runs Stim
outside the sandbox and asks the user to stop that stimd, since it serves every
workspace of the home. Stim does not replace it automatically.

## stimd runs at the priority of an app

On macOS every launchd job that runs stimd sets `ProcessType` to `Interactive`:
the transient job `launchStimd` writes, which a command and a handover at an
engine switch go through, and the LaunchAgent `stim service install` writes.
launchd.plist(5) gives a job without `ProcessType`, or with `Standard`, light
CPU and I/O throttling, and stimd's children inherit it:
Metro, the builds it runs, the offload probes and the tools it starts. On a
loaded worker stimd missed `build.offer` and health deadlines while it ran
throttled (#5925); that the throttling caused the misses is not proven end to
end. `Adaptive` moves a job between Background and Interactive by its XPC
transactions, and stimd's clients reach it over a Unix socket and HTTP, never
XPC, so an Adaptive stimd stays in Background. The man page reserves
`Interactive` for a job that an app's responsiveness depends on and that cannot
be made Adaptive, which is stimd's case.

Measured on macOS 27 with throwaway jobs in the user's domain, each running a
shell and a child, read with `ps -o pri` and `launchctl print`:

| `ProcessType` | spawn type  | priority, job and child |
| ------------- | ----------- | ----------------------- |
| unset         | daemon      | 20                      |
| `Standard`    | daemon      | 20                      |
| `Adaptive`    | adaptive    | 4                       |
| `Background`  | background  | 4                       |
| `Interactive` | interactive | 31                      |

31 is the priority of a process started from a shell. A stimd that Desktop
starts as its child, or that a command hosts attached, runs outside launchd and
is not changed here; its priority was not measured.

The priority of a running stimd follows the job that started it. A stimd that
an older build started, including the first successor an engine switch onto
this build starts, runs at 20 until the next handover. Stim does not edit an
existing LaunchAgent for this: a unit installed before keeps `Standard`
until `stim service install` runs again, and launchd reads a plist only at bootstrap, so after a reboot or a login
such a unit starts stimd at 20 again. The stale-unit check (#6009) compares
the unit's `ProcessType` with what `renderPlist` writes, and `stim service
status`, `stim doctor` and `stim setup` print the `stim service install`
remedy, the only path for such a unit.

Maintenance children keep the priority they had: they run at stimd's priority,
now 31, except the size walks under `nice -n 19` and the fingerprint children
at nice 10. On macOS `nice` lowers only CPU, not I/O, so a low-priority walk
of a target whose volume a pressure sample reads at normal (a volume that
could not be read reads normal) also runs at a throttled I/O policy: `/usr/sbin/taskpolicy -d utility` on macOS, by its
absolute path so a walk's PATH cannot drop it, and `ionice -c3` on Linux when
`ionice` is on PATH. A throttled walk that fails is not retried: a host whose
`ionice` rejects its arguments is outside the supported model (#6063). Windows
keeps `nice` alone. Any other low-priority walk, including one whose level the
caller gave instead of a sample, gets `nice` and no I/O throttle. Today only the Cargo
trim plan samples each target's volume, so only its `du` is throttled. The cap's
size scan, the cap trim, the dependency and status walks and the
unmanaged-usage scan keep `nice` alone: none of them has a sample of the walked
volume, and a target can sit on another volume than the ones the home's level
comes from.
gc's delete of a trash entry runs its `rm -rf` on the same throttled command
line below the critical level, and at stimd's priority at critical. An `rm`
that fails is not run again on another command line; the in-process walk that
follows, at stimd's priority, removes what it left. Maintainer
decision: "Replace with rm -rf", 2026-11-20, relayed by the coordinator (#6048).
Plain regenerable workspace outputs use the same short-lived, supervised
remover (#6105). Normal cleanup throttles its I/O; callers already handling
high or critical pressure use ordinary I/O. Existing path, volume and in-use
checks run inside their workspace claims before launch, and those claims last
through child cleanup. Cancellation or unverified child cleanup cannot enter
the in-process fallback. Cargo and other lock-bearing deletes retain their
existing paths. Windows retains the in-process remover; no low-I/O child is
introduced there.

`utility` is the milder of macOS's two throttled policies.
`taskpolicy -b` was rejected: it also moves CPU into the background band, and
under a load average of about 300 its walks took 2 to 3.5 times as long as a
niced walk, where `utility` and `throttle` took no longer. The `lsof` and `ps`
reads of the Cargo trim and the background delete of a worktree's trash keep
`nice -n 19`, and every other child keeps stimd's priority, for the reason the
clamp below was dropped. A
QoS clamp that lowered every maintenance child at normal pressure was built for
this change and dropped before 2.0 (#6025). It had to exempt every child that
holds a lock a command waits on, and every child that may start a long-lived
shared process, such as git's fsmonitor daemon, an ssh `ControlPersist` master
or the adb server, which keeps the clamp for later foreground work. That list
cannot be completed from inside Stim. Less maintenance work comes first and is
done before 2.0 under #6025: the ladder paces on bytes freed and the
maintenance lane never runs beside it. After 2.0: measure a foreground build
with the lane running, and only if that shows a cost, do not start maintenance
at normal pressure while foreground work runs, never holding it back at high or
critical pressure.

Maintainer decision: "I really like all 6 points lets do them all!", 2026-11-20
([#6047](https://github.com/appandflow/stim/issues/6047)). Point 4 of those six
is background I/O priority for cleanup work below critical pressure. That a
size walk runs without the I/O throttle at high and critical applies the
maintainer's rule for sweeps, "it should be based on pressure lvl, critical
should prob just delete right away" (2026-11-20), to walks; the coordinating
session chose that, and the command each platform uses, not the maintainer.

Maintainer decision: "yea stim itself is fine at interactive I am good with", 2026-11-19.
[Decision on #5925](https://github.com/appandflow/stim/issues/5925#issuecomment-7023460880).

The request "Can priority be based on disk / ram load, so if high/critical it
becomes very important" (2026-11-19,
[#5925](https://github.com/appandflow/stim/issues/5925#issuecomment-7023456720))
is met at high and critical pressure, where maintenance runs at 31, and deferred
at normal pressure by #6025.

Maintainer decision: "I agree lets do this and ur recommendations from prev messages, also lets do the changes now that u flagged as after 2.0 id rather delay than ship what we have", 2026-11-20.
[Decision on #6025](https://github.com/appandflow/stim/issues/6025).

## Collect diagnostics with the existing reports

The [diagnostic procedure](../website/docs/dev-server-and-logs.md#collect-diagnostics-for-a-stimd-problem)
uses `status`, `doctor`, `engine status`, and the affected home's daemon logs
and state records. It tells the reporter what to preserve for correlation and
how to redact the excerpts before sharing.

Maintainer decision: "start with a documented redacted diagnostic collection procedure. Proceed with the daemon logging fixes. Defer a public `stim doctor --bundle` flag.", 2026-11-13.

[Decision on #5582](https://github.com/appandflow/stim/issues/5582#issuecomment-6864811705).

## A detached stimd stays up 15 idle minutes and under disk pressure

A detached stimd exits once its ticks have found, for 15 minutes, nothing
running in the home, no pending work, disk pressure at normal, no slow pass and
no contact. The clock starts at the first such tick, or at a command's contact
after it, and is a time, not a count of ticks: the interval moves between 60 s,
5 minutes and ticks on demand, so no count holds a fixed time. A tick that
finds anything clears it, and so does a contact during the engine check before
the exit. The clock is wall time, so a Mac asleep through the window exits on
its first tick after waking if the home is still quiet. An attached stimd
never exits idle; its command ends it. A test that passes a short `tickMs` gets
a window of 15 tick lengths.

Disk pressure above normal is a reason stimd stays up, named in its
`daemon_tick` record as `the disk pressure level is <level>`, so the 15 minutes
start only once pressure is back to normal. Memory pressure does not hold it,
and neither does disk pressure in a home with no config, where no ladder runs.
While disk pressure is the only reason and the last ladder pass freed nothing,
a tick runs every 5 minutes instead of every minute, so a stimd held by space it
cannot free does not measure and pace the ladder every minute for nothing; a
command's contact, or pressure with other work or a device log stream in the
home, brings it back to the minute. In report mode the ladder never frees anything, so a stimd under
pressure stays up at the 5-minute cadence until pressure ends.

A stimd that starts while disk pressure is above normal runs its first tick
about 10 seconds after boot instead of after one interval, except in
`daemon.mode` off, which runs no ladder and would only end sooner, before the
request that started it lands. The 10 seconds let a `stim gc` or build headroom
request from the command that started stimd reach the disk owner first, so the
scheduled pass queues after it. A tick that runs before the 10 seconds, such as
one a command under the hard floor asks for, is that first tick, and none is
added after it. That tick takes its disk turn like any other: every ladder pass, `stim gc` pass and build headroom run takes turns on
the disk owner of stimd's passes thread (LLP 0001, One task runs every gc
deletion), and a command under the hard floor asks stimd for a tick and runs no
ladder of its own (LLP 0001, Queue ownership replaces the maintenance claim).
So the first tick never runs a ladder beside a gc or headroom request from the
command that started stimd. A request that arrives after the 10 seconds, for
example a build's headroom after a long prebuild, waits for the first pass to
end, and a hard-floor tick request that arrives while the first tick runs is
answered by the next tick, so that command waits for two ladder passes.

Maintainer decision: "Ok I think current design is ok, but lets keep it up just a bit longer when idle like 15 mins", 2026-12-08 (quoted on [#7177](https://github.com/appandflow/stim/issues/7177#issuecomment-7533198576)).

Maintainer decision: "Lets do the stay up under disk pressure too", 2026-12-08 (quoted on [#7177](https://github.com/appandflow/stim/issues/7177#issuecomment-7533198995)).

Maintainer decision: "Lets make it run immediatly under pressure, just make sure it doesnt conflict with commands that run it in process", 2026-12-08 (quoted on [#7177](https://github.com/appandflow/stim/issues/7177#issuecomment-7533199331)).

Maintainer decision: "Lets wait like 10s so a scheduled pass is queud after the command one", 2026-12-08 (quoted on [#7177](https://github.com/appandflow/stim/issues/7177#issuecomment-7535288860)).

Chosen by the implementing lane, not the maintainer: the clock from the first
empty tick, wall time across sleep, holding for disk pressure and not memory,
the 5-minute cadence after a ladder pass that freed nothing, and the same hold
in report mode.

## The logs name who switched the engine or changed a setting

An engine switch, a setting change and a full disk each leave a record that says
what happened and who asked, so an incident can be read from the logs instead of
reconstructed from code. Reason: on 2026-12-17 the engine moved to an older
version and back within 15 s, a machine setting held a value nobody remembered
setting, and a full disk left only a debug line (#7480).

- **Engine requests** are logged by the process that asks (`promote` when it is
  not a step another process handed it), as `engine_switch_requested` in that
  home's `daemon.ndjson`, with `setBy`, the requested source, the requesting copy's path and version,
  and Stim Desktop's bundle when it ran the request. The record is written on
  the requesting side because the pointer is written by the target build, which
  can be older than this logging and would drop new fields. stimd adds
  `engine_switched` when it sees the pointer move, with the pointer's `setBy`.
  Both are warn records when the engine moves to an older version.
- **Setting changes** are recorded where a config layer is written
  (`applyConfigSetting` for `config.json`, the committed `.stim.json` writer), so
  every surface is covered: `stim settings`, Stim Desktop, another machine or a
  phone through stim-server, and Stim's own writes. One record per effective
  change goes to `$STIM_HOME/logs/settings.ndjson`, which grows only when a
  setting changes. A sensitive setting, or a key the registry does not define,
  records `[redacted]` for its values. An object setting, such as `services` or
  `cache.options`, records only the member paths added, removed or changed,
  never a member's value, because its members are free-form and can hold
  credentials under any name. Other settings record old and new values only
  when the registry types them as a boolean, number, choice, path or plugin
  reference, or the key holds a host, a placement, a build or device name, a
  branch or a list of paths or hosts; a URL, a command line or an argument list
  records `[changed]`. The rule is a list of keys that may show values, not a
  pattern for secrets, so a new setting shows no value until it is listed. A
  file edited by hand is not seen.
- **A full disk** (ENOSPC or EDQUOT) seen by stimd's logger, a command's
  top-level error or a failed native build's transcript is logged once per
  volume every 10 minutes as `disk_full`. The limit holds across the home's
  processes by reading the tail of `daemon.ndjson`, so it needs no state file
  that the full disk could refuse; a record that cannot be written does not
  count.

Chosen by the implementing agent, not the maintainer: the event names, the
settings log file and its fields, the source labels, the 10 minute limit, and
logging engine requests on the requesting side.

## Logs keep two tiers

stimd's log and the CLI debug log each have a long-term file and a short-term
file beside it. `core/state/log-tiers.ts` routes every record by its event. An
event not in its table goes to the long-term file, so a new event is long-term
unless it is added there. The long-term files hold what happened and why, sized
to keep weeks: `daemon/daemon.ndjson` keeps starts, exits, warnings, errors,
each ladder rung's `daemon_step` and every `pressure_action` that acted; `logs/debug/cli.ndjson` keeps runs and requests to other machines. The
short-term files, `daemon-recent.ndjson` and `cli-recent.ndjson`, hold
per-event debugging and keep hours to days: ticks, step timings, engine
pin and drain records, build-output deletions that freed nothing (not a
partial one, whose size walk timed out), report-mode
previews that measured nothing, and child processes. Other actions that report
0 bytes, such as stopping Gradle, Kotlin or watchman daemons or a dormant stage
that archived logs, did act, so they stay long-term. Each file rotates at 8 MiB and keeps one older generation.

Records with no debugging value are not written at all. A child that ended
in under a second with success writes nothing; a failed or slow one writes
its `exec` record. An async child still running after 1 s writes `exec.start`
then, and a synchronous child whose budget is 60 s or more, or unbounded,
writes it before it runs (no timer fires during a synchronous call), so a child
that outlives its caller's deadline is still named (#3087). A short-term `pressure_action` is not
written again for the same target until its message changes apart from its
numbers, or until the target frees something.

Reason: on a busy machine the CLI debug log kept 25 minutes and the daemon log
2.7 days, because routine records filled both (#7480).

Maintainer decision: "maybe can have different log files so we can keep spammy ones for short term event debugging but dont lose longer term ones", 2026-12-17.
Maintainer decision: "unless the spammy ones are just completly useless amybe jsut remove", 2026-12-17.
[Decision on #7480](https://github.com/appandflow/stim/issues/7480#issuecomment-7825707995).
The table's contents, the file names, the 1 s and 60 s exec thresholds and
the repeat rule were chosen by the implementing lane, not the maintainer.

## Provenance

Maintainer decision: "I approve of all fixes", 2026-11-12.

That approval covers fixes 3, 4 and 6 of issue #5579 as proposed: the next stimd logs
that its predecessor died uncleanly and counts it, uncaught errors go to
`daemon.ndjson`, SIGHUP is handled on the detached path; the crash hold keeps its
count across clean exits, counts startup failures, does not blame the build for
home-state faults and is shown in `stim status` and `stim doctor`; a handover that
ends with no successor is logged and makes the client start one. How they are built
was chosen by the implementing lane and the coordinating session: the history file,
the `kept` mark on the claim, the boot-id comparison, the forced exit 5 s after a
second signal, the classification of home faults, and the marker file. A review of
the first version and the coordinating session added the cause classes, the
threshold of five for unknown deaths, the rule that a refusal is no crash, the
hold that never refuses an attached stimd and lets commands fall back, `doctor
--fix`, and the exit code 1 for every abnormal shutdown; none of these is the
maintainer's wording.

The implementing lane of issue #5774 chose the whole section on reporting a stimd that
does not answer, none of which is the maintainer's wording: the 3 s wait, the 100 ms
retry, the probe frame, the 10 s watch interval, probing on every `status` and
`doctor`, the finding code and its cost level, and dropping a result taken against
another claim holder. The maintainer's "Work on all those and lmk tomorrow",
2026-11-15, made #5774 part of the 2.0 work; it did not choose these. The
socket-presence check that fix 1 of #5579 names is not part of this change.

Maintainer decision: "Start work on all those, as well as any bugs that causes disk space that should be reclaimable", 2026-12-17.

That decision made the logging items of issue #7480 work to do. It did not choose how the
section on naming who switched the engine or changed a setting is built; see the paragraph
that closes that section.

Related: #5579, #7480.
