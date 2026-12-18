# LLP 0012: Stim Desktop and the matching-home engine

**Type:** Decision
**Status:** Active
**Systems:** Desktop, Engine, Server, Stimd
**Author:** Codex
**Date:** 2026-11-12
**Related:** LLP 0008, LLP 0009, LLP 0010

## Use the engine that owns the home

The macOS app lives in `apps/desktop`, a Swift package outside the pnpm
workspace; see its README. It reads state and runs Stim operations through the
matching-home stim-server, the net thread inside that home's stimd. Desktop
reads `run/stimd.json` and `run/desktop.key` to connect, and accesses workspace
and operation state only through the server. It reads the separate machine
engine pointer and manages its bootstrap runtime when needed. That store is
independent of `STIM_HOME`, even though the default paths share `~/.stim`.
Desktop never falls back to an external Stim CLI. It proves the key in `run/desktop.key`
(0600, written by stimd when it starts) with `desktop.authenticate` for its
Desktop-only methods; a local connection without that proof keeps the local
read and control capabilities only. A separately installed CLI is optional for
coding agents and terminal use. External bootstrap tools run through
`ProcessStream`.
It connects through stimd's CLI socket, whose path `run/stimd.json` names
(normally `$STIM_HOME/run/stimd.sock`; when that path exceeds macOS's 103-byte
limit, `/tmp/stim-sockets-<uid>/<sha256-of-normalized-socket-path>.sock`). The
first frame is `{"kind":"desktop"}`; `net.ensure` starts the net thread and
answers `{port, listening: true}` or why it cannot start, and `net.connect`
hands the rest of that connection to the net thread, where it speaks the
WebSocket protocol as a local client. The socket's directory is mode 0700 and
owned by stimd's user; the socket serves only that user without pairing or
Noise. stim-server binds no Unix socket of its own.

A bundled server and an adopted process on a fixed port could hold a different view of the same home. The matching-home connection has one state and operation owner and follows engine updates without a second Node runtime bundled in Desktop. [Desktop engine migration](https://github.com/appandflow/stim/pull/5365), [Single resident engine](https://github.com/appandflow/stim/pull/5380).

## A paired server owns its own work

Desktop can also pair as a client with another machine's
stim-server, as the phone app does: it spends a `stim pair` token in
protocol 2's Noise handshake, requires the payload's server-key fingerprint, and
keeps its per-pairing client private key and pinned server key in the macOS
Keychain, never under `$STIM_HOME`. The pinned key is the trust boundary;
Desktop accepts Tailscale endpoints and supported private IP literals, and `stim pair` refuses a Funnel route. A remote server grants it only the capabilities recorded for its key:
`read`, plus `control` for a `--control` pairing. `desktop.*`, `route.setup`,
`machines.update.*` and `device-host.sessions*` stay Unix-socket-only. Desktop
treats every remote message as untrusted input, never turns a remote path into a
local file or process, and never stores another machine's workspace data on
disk.

Viewing another server and asking a remote worker to run a local workspace have different owners. An address locates the paired server and its pinned key authenticates it. The private LAN parser brings Desktop in line with phone pairing while keeping the same key proof. [Pairing with owning servers](https://github.com/appandflow/stim/pull/4489), [Desktop LAN pairing](https://github.com/appandflow/stim/pull/5015).

## A command does not continue across a stimd restart

A command's admission (`op.begin` and its token) lives only in the memory of
the stimd that gave it, and so do its device lease ticket, its Metro ticket and
its readiness wait. A command waits automatically before that admission: while
a stimd starts, and while a stimd of another build hands the home over to one
of this build. Once a stimd has admitted it, a command whose stimd goes away (a
crash, a kill, a service restart) fails at its next step that uses the
admission with `STIM_DAEMON_UNAVAILABLE`, a message that says stimd stopped
while the command was running, and the remedy to run the command again; a step
under way settles as soon as the admission's connection ends. Those steps are the
device lease (`lease.prepare`/`lease.acquire`), Metro
(`metro.prepare`/`metro.wait`), the managed tunnel (`tunnel.ensure`), the
device log stream (`logs.start`) and launch verification (`readiness.wait`).
A command queued at a build, boot or test slot keeps its place, since that
queue is claim files, and fails at its next such step. The CLI does not admit
the command again and repeats no step. A command that already held an
admission, its own or one it took for a single request such as the managed
tunnel's, starts no stimd for the rest of its run: wherever it would start one,
including to observe its owned browser, it fails with the same error instead.
`stim start` does not report a dev server as started, or as already running,
once its admission is lost. A lease the lost stimd granted while its reply
was under way is released by the CLI. The device lease does not fall back to a
local lease, and a launch whose readiness wait or final coverage read finds
its admission lost fails instead of ending `unverified`, since a lost stimd is
not missing evidence (invariant 11).

A rerun costs little: the build is cached, the next stimd adopts a running Metro
by its claim (one still starting is waited for, not restarted) and resumes the
device log streams. A lease whose issuing stimd went away is released by its
token in the CLI, also when the operation is cancelled.

An engine switch waits while admitted commands pin stimd, so it does not cut
one. A stimd that decided to exit idle exits only if, after it checked the
engine, no command is admitted, no net thread runs, no tick request waits for
its answer and no client contacted it within the last tick interval. A `stim ci`
hold of a persistent stimd that is ending when it asks waits for it to go and
pins the stimd that replaces it, starting one when none did; a stimd of another
build, or one an attached command hosts, is refused at once. A stimd that stops
while the hold holds it is not replaced: the hold prints one stderr line, and
the job's next command admits itself.

Maintainer decision: "And yes i think the resumeability thing was maybe a bad idea? If we can avoid by having clear errors if we interrup commants or have stuff wait automatically it would be better", 2026-11-20 (quoted on [#6025](https://github.com/appandflow/stim/issues/6025#issuecomment-7031965051)).
It replaces the CLI re-admission that followed from the decision of
2026-11-12 on [#5579](https://github.com/appandflow/stim/issues/5579#issuecomment-6835670519).

Chosen by the implementing lane, not the maintainer: the exit code stays 1, the
CLI waits up to 1 s for the admission's connection to close before it reads a
failed step as a lost stimd, and the CI hold's 30 s wait for an ending stimd
before it pins.

## A service stimd serves the service port

The stimd that holds a home a service unit serves listens on the unit's port.
Where the unit follows the engine, the job ends up the owner (LLP 0009, Service
and engine updates): a holder that accepts the job's ask below exits once no
command runs, and the job's restart then takes the home back.
Any starter can win the home after a handover: the successor, the unit's own
restart, or a stimd a command started, which has no service options and, with
a saved share, runs a share-only net thread on a random loopback port. So the
unit's process (`--service` without `--carried`), when it finds a stimd holding
the home, asks `net.ensure` with `service: true` and the values of its bare
`--env` names, which the holder may not have. When the holder runs a
share-only net thread, stimd replaces it with one on the service's options and
those values (the values reach only that thread, never a successor's
arguments; the new thread restores the saved shares), unless work pins stimd,
in which case it refuses and the unit's next restart asks again. An ask that
waits on the stop gets the service's thread. A service's ask that starts the
thread or the move holds the service's ownership from that moment, so Stim
Desktop cannot replace the thread while it starts; a thread that does not
listen on the service port releases it, and a move that fails puts the
share-only thread back on its previous options so saved web shares keep
serving until the next ask retries. stimd handles every `net.ensure` one at a time, in arrival order, against the thread as it is when the ask's turn comes, so one rollback configuration and one ownership reservation exist. A move's rollback restores the share-only options the thread ran on, never a proposal that did not start. A matching service ask joins a thread that is still starting. A service ask for port 0 matches any port, on the loopback setting alone. A thread start has no deadline of its own: an ask waits for it as it did before the queue, and the start is bounded by its own steps. The boot start of `stim serve` or of saved shares is the first turn of that queue. A service ask that finds a running thread that is not share-only and whose loopback setting or port differs from the service's is refused without taking ownership. Once the service's thread runs,
Stim Desktop no longer moves it. A net thread that serves clients on other
options (Desktop's or `stim serve`'s) is not replaced: the asker exits 1
naming both ports, and `stim service status` names the holder's port. Which of
the two owns the home then is the open decision of
[#5095](https://github.com/appandflow/stim/issues/5095).

stimd records its net thread's port as `netPort` in `run/stimd.json` (null
while none listens). Once stimd closes its net thread for good, no ask starts
another.

Maintainer direction: "can u check the update process to make sure this doesnt happen? Can we make sure stimd always uses same port so this wont hjappen", relayed on [#5811](https://github.com/appandflow/stim/issues/5811).

Chosen by the implementing agent, not the maintainer: replacing only a
share-only thread, refusing while pinned rather than deferring, and leaving a
unit that names one engine build to `stim service install` (status reports
it), serving every `net.ensure` one at a time in arrival order, matching a service ask for port 0 on the
loopback setting alone, and refusing a service ask whose options do not match a
running non-share thread.

## The gc report answers from its cache

Desktop's cleanup report is a gc dry run that takes minutes on a machine with
many checkouts, so stim-server never makes Desktop wait for one.
`desktop.reports.get {report: "gc"}` answers at once with the last good
report and `measuredAt`, the time its sweep started. While no report exists it
answers `pending: true` with no value, never zeros. stimd keeps the report
fresh (LLP 0001, "stimd keeps the gc report fresh"), and stim-server reads the
file it writes: on each read, when the file changed (its modification time)
and holds a report measured after the one it has, stim-server takes it, so a
sweep stimd or `stim gc --dry-run --refresh` ran reaches Desktop. stim-server
runs at most one sweep of its own, in process, and never on the report's age:
it starts one when the report is missing, or after `desktop.reports.invalidate`
asked for fresh. stimd's refresh and a CLI `--refresh` may scan beside it. An
invalidation starts a sweep at once only for a subscriber, and one that
arrives during a sweep never aborts it but makes one more sweep follow.
`refreshing` is set while a sweep runs, and `error` carries the last failed
sweep's reason while none does; a failure keeps the last good report, and
with none the next sweep waits 5 minutes unless fresh is asked for. The sweep
has a 15 minute budget instead of the API's 60 seconds, and it saves its
result to `$STIM_HOME/gc/report-cache.json` unless the file already holds a
report measured later. The CLI's gc read writes the file and core reads it.
Phone machine details read the same entry. Desktop reads without invalidating
on its polls, every 15 seconds while a sweep runs or no report exists (backing
off to 5 minutes after failures) and every 5 minutes otherwise, and asks for
fresh only from its Refresh button and after an action that changes storage.
Nothing deletes from this report: a gc pass and `deleteGarbageItem` read their
candidates again before they act. Desktop's **Runtimes and System Images**
section also deletes an unused iOS simulator runtime (`{kind: "runtime", id}`)
or Android system image (`{kind: "system-image", package}`) directly through
`desktop.gc.item.subscribe` after confirmation: `deleteGarbageItem` re-reads
live simulators or AVDs and refuses (fails closed) if any simulator or AVD
uses it, if listings are incomplete, or in a scoped `STIM_HOME` (LLP 0002),
then runs `xcrun simctl runtime delete <id>` or `sdkmanager --uninstall <package>`
with a 10 minute budget.

Maintainer decision: "idk why it shows copy? Can we give option to delete instead", 2026-12-18, quoted on [#7509](https://github.com/appandflow/stim/issues/7509#issuecomment-7850352273).

A sweep stim-server runs streams its parts as it reads them: the maintenance
plan, the storage sections, then the device inventory. While it runs, the
snapshot's `partial` holds the payload keys read so far, when the sweep
started and when each finished part started; `value` stays the last complete
report, so an older Desktop and phone details read only whole reports, and
`partial` is left out of a snapshot it would carry past Desktop's 16 MiB
message limit. Desktop's reads during a sweep lay `partial.value` over that report and keep
each part's time; a first sweep shows nothing until it finishes, since the
page reads a report without an inventory as one from an old stim. stimd's
background sweeps do not stream: their report reaches Desktop when the file
lands. `stim gc --dry-run --refresh` names each part on stderr as it lands.

Maintainer decision: "can scan like stream in, and is it possible to further reduce git calls", 2026-11-27, quoted on [#6606](https://github.com/appandflow/stim/issues/6606).

Chosen by the implementing agent, not the maintainer: three parts rather than
one per section or checkout, and Desktop reading partial parts on its existing
15 second polls during a sweep rather than through a subscription.

Maintainer decision: "also could stim mostly return its cached values, unless maybe deskt ask for fresh", 2026-11-27, quoted on [#6606](https://github.com/appandflow/stim/issues/6606).

Maintainer decision: "how reliable is stimd cache tho? If it is we might want to return cached values always?", 2026-11-27, quoted on [#6606](https://github.com/appandflow/stim/issues/6606).

Maintainer decision: "Ideally we really need everything to use the same caches, and unless only server needs it stimd should keep it fresh", 2026-11-29, quoted on [#6612](https://github.com/appandflow/stim/issues/6612#issuecomment-7249309926). Asked "Should I rework #6623 and #6625 that way, with the report built from stimd's gc marks and no new stimd job, before the release?", the maintainer answered "Yes", 2026-11-29, quoted there too.

Chosen by the implementing agent, not the maintainer: the 15 minute sweep
budget, the 5 minute retry after a failed first sweep, Desktop's poll
intervals, and stim-server taking a newer file on reads rather than watching it.

## Doctor and remote reports are read fresh only after a change

A doctor report takes over a minute on a loaded Mac, and an invalidation
aborts the read under way, so a poll that invalidated restarted a read another
poll had started. The Machines page's doctor reads on its polls, its page
load, its Android detail and the hosting check send a plain
`desktop.reports.get`: stim-server answers with a report under a minute old,
or joins the read under way. A retry, closing the Add Machine sheet, an Ask, a
removal, a finished machine update, a changed `remote.machines` list and the
automatic build-machine check invalidate first. An automatic update starts
only from a fresh read, and only on a machine the current list still names. A
poll that shows an outdated machine asks for one fresh read to confirm it, so
a report cached before a machine updated or before a machine was added cannot
start an update or delay the next automatic check. While a machine waits for approval
after an Ask, the page's 15 s poll can show the approval up to a minute late.
The Add Machine wizard invalidates,
since it waits for an approval on another Mac that the local server cannot
observe. The remote listing, read once when the page opens, invalidates
because a Remove acts on the pairing it names. The sidebar's setup check and
the debug log export still invalidate: the sidebar reads only when setup
inputs changed or a command made doctor due, and the export is a person's
explicit request.

Maintainer decision: "use ur recs for all of them", 2026-12-07, quoted on [#5900](https://github.com/appandflow/stim/issues/5900), choosing that doctor and remote reports do a plain get on background polls and invalidate only on Refresh or after an action, as gc does.

Chosen by the implementing agent, not the maintainer: which reads count as
polls and which as actions, and keeping the wizard, the sidebar setup check,
the remote listing and the debug log export on fresh reads.

## Machine details use the Settings window's navigation

In Settings > Connections, **This machine uses** pushes the selected machine
onto a SwiftUI `NavigationStack`. This keeps Back in the window toolbar and
leaves the machine card for status and actions. The direction picker stays
outside the stack so changing direction returns to a list.

The implementing agent chose the native grouped `TabView` style on macOS 15
and later. It keeps the Settings tabs in the content area so the stack owns
the toolbar. On macOS 27, the default Settings toolbar counts Back as the
first tab and opens App settings. macOS 14 uses the default style because
grouped tabs require macOS 15, so there the machine page hides the toolbar Back
and shows its own Back above the page.

Maintainer decision: "Native NavigationStack (Recommended)", 2026-12-16, quoted on [#7371](https://github.com/appandflow/stim/issues/7371).

## Engine updates are opt-in

stimd moves the machine engine and replaces an older Stim Host in
`~/Applications` only when `engine.autoUpdate` says so. The default is `off`,
and an unset setting reads as `off` in both places that decide (`autoUpdateOn`
and `keepHostCurrent`). `on` updates every engine; `auto` keeps its earlier
meaning, the engine of Stim Desktop or a service plus Stim Host for any engine.
The team's machines set `on` in their machine config.

With updates off, Stim still says when a newer release exists. The
`stim guide` STATUS block checks public npm with a two second timeout and
caches answers by channel for a day. For managed engines it combines those
answers with stimd's observations and identifies the source of the notice.
`updateCheck.disabled` in the repository-root `.stim.json`, or any nonempty
`STIM_NO_UPDATE_CHECK`, turns that check and its notice off, for a project
that pins its stim version and cannot take a release when it appears. It
changes nothing about stimd's own update checks, which `engine.autoUpdate`
governs. Manual updates follow the engine's configured channel. A same-major notice
can describe the automatic-update opt-in, and a `next` engine can also see
an informational notice for `latest`. `stim engine status` reads the same
caches without a network call and prints
one more line if Stim Host is older than the version the running build pins,
naming the setting under which stimd installs it at its
next start. Only `stim engine status` checks Stim Host, because reading the pin
loads the server bundle, a cost `stim guide`, which agents run often, should
not pay. A phone that speaks a newer phone API
keeps its existing update card; stimd checks for a newer engine on its hello
only under `on` or `auto`.

stimd's own check runs every `engine.updateCheckMinutes` (default 1440, a
day; at least 15), which it reads at each tick, so a machine that follows
`next` can pick up builds soon after they publish without a script that pins
each version. Every stimd of an engine shares the check time in
`update-check.json`, so the floor holds an engine to about four `npm view`
calls an hour. The checks that Stim Desktop, a phone or a crash hold ask for
keep their one-hour gap.

Maintainer decision: "Can we allow updating check time so we can make it every 30 min then it should work like the script?", 2026-12-07, quoted on [#7033](https://github.com/appandflow/stim/issues/7033).

Chosen by the implementing agent, not the maintainer: the name
`engine.updateCheckMinutes`, the default 1440 and the minimum 15.

An automatic update stays within the engine's major. stimd reads the channel's
tag and published versions in one `npm view` and moves to the tag when it is in
the same major, otherwise to the newest release of the engine's major on that
channel, stable only on `latest`. It records the observed channel tip in
`update-check.json`. When `stim engine status` reports a later major on the
engine's channel, it says a manual update is required. Under `off` stimd makes
no check, so a later major reaches a person through the `stim guide` public npm
check. A person's `stim engine
update` follows the channel's tag across a major: they asked, and a major only
changes a frozen surface (RELEASE.md, rule 6), whose migration the release
notes give.

Maintainer decision: "Can we default to no auto update, but turn on on our machies", 2026-11-29, quoted on [#6681](https://github.com/appandflow/stim/issues/6681).

Maintainer decision: "We should keep suggesting to update and turn on autoupdate but i think it is better off", 2026-11-29, quoted on [#6681](https://github.com/appandflow/stim/issues/6681).

Maintainer decision: "Also does it consider major versions? I think auto update shound not update past majors", 2026-11-29, quoted on [#6681](https://github.com/appandflow/stim/issues/6681).

Maintainer decision: "use ur recs for all of them", 2026-12-07, quoted on [#6911](https://github.com/appandflow/stim/issues/6911), choosing a project-scope setting with `STIM_NO_UPDATE_CHECK` as its env name.

Chosen by the implementing agent, not the maintainer: the key
`updateCheck.disabled`, reading it from the repository-root `.stim.json` so one
committed file covers every app of a monorepo, and keeping the variable's
meaning that any nonempty value turns the check off (RELEASE.md, rule 5).

Stim Desktop updates itself, so when it needs a newer engine than the
installed one it still moves the engine, whatever `engine.autoUpdate` says: at
once for an engine it installed, behind Update Engine otherwise. It moves to
exactly the version it names (`StimEngineVersion`), not the channel's newest,
so it never crosses that version's major and lands on the build it was released
with. It runs the installed engine's `engine-select --release <version>
--set-by update:desktop` rather than a CLI command, because the installed
engine is older than Desktop and its `stim engine` commands can only follow the
channel tip or pin (`use`). The promotion leaves no pin. Desktop passes `--explicit` to clear a pin
behind Update Engine or move a `latest` engine to `next` for a prerelease. The
selector checks crash history for both paths under the promotion lock. The
Desktop release build checks the exact published npm tarball for
`stimDesktopPromotionProtocol: 1` before recording that capability in the app
bundle. Publishing builds require the marker. Artifact-only dry runs can build
against an older engine. Desktop refuses exact promotion without it, since the installed
selector can predate the checks and relies on the target selector at handover.
Desktop shows the selector's refusal, busy response or staged update in its
server status. Desktop and stimd automatic updates preserve an equal or newer
staged release under the same lock.

Maintainer decision: "desktop has its own auto update feature and can update stim to the engine it needs yes", 2026-11-29, quoted on [#6681](https://github.com/appandflow/stim/issues/6681).

Chosen by the implementing agent, not the maintainer: keeping `auto` as a
choice with its earlier meaning; reusing the `stim guide` STATUS check and
`stim engine status` as the places that suggest the update rather than adding
one; naming the setting rather than an install command for an older Stim
Host; manual `stim engine update` crossing a major; Desktop targeting exactly
the version it names rather than the newest of that major; and Desktop's
build-machine updates staying behind their own preference.

## Code

- [Home and socket discovery](../apps/desktop/Sources/StimKit/StimHome.swift), [machine engine paths](../apps/desktop/Sources/StimKit/EngineState.swift), [server lifecycle](../apps/desktop/Sources/StimDesktop/ServerController.swift), and [paired endpoint validation](../apps/desktop/Sources/StimKit/PairingPayload.swift).
- [Failing a command whose stimd went away](../packages/stim-cli/src/daemon/client.ts).
- [stimd socket](../packages/stim-cli/src/stimd/main.ts) and [Desktop bootstrap proof](../packages/server/src/desktop-bootstrap.ts).
- [The cached gc report](../packages/server/src/desktop-reports.ts) and [Desktop's polls](../apps/desktop/Sources/StimStores/GcReportStore.swift).
- [The Machines page's doctor and remote reads](../apps/desktop/Sources/StimDesktop/BuildMachinesModel.swift).
- [Desktop's engine move](../apps/desktop/Sources/StimKit/EngineInstall.swift), [automatic engine updates](../packages/stim-cli/src/stimd/auto-update.ts), [Stim Host updates](../packages/stim-cli/src/stimd/host-update.ts) and [the update suggestions](../packages/stim-cli/src/guide-status.ts).
