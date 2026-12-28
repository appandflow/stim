export default {
  summary: 'Querying the merged NDJSON timeline, and what --errors means',
  body: () => `LOGS

If Stim is not installed globally, replace stim with npx stim.

AGENT-DEVICE WORKSPACE STATE

stim agent-device <args> runs agent-device in this workspace's state
directory, on its device (guide agent, DRIVING THE DEVICE). Read its actions
in stim logs --source agent while the session is open. For hosted iOS and
Android, the wrapper records the command name and result locally. The host
keeps the details. When you run agent-device directly on this machine, opt in
to the workspace's state directory reported as agentDevice.stateDir in the
stim ios, android and macos output and in status. Read it once from status,
run from the app root:

  STATE_DIR="$(stim status --json --current | jq -r '.environments[0].agentDevice.stateDir // empty')"

Then prefix each agent-device command, so the choice survives shells that do
not keep exports:

  AGENT_DEVICE_STATE_DIR="$STATE_DIR" agent-device open <bundle id> --platform ios --session <name>
  AGENT_DEVICE_STATE_DIR="$STATE_DIR" agent-device snapshot --session <name>

The path is $STIM_HOME/workspaces/<name>/agent-device.noindex. stim start, or an ios
run of an app without Metro (Exact), creates it and writes boot-hook.json
there: an agent-device that reads it runs stim revive
(guide metro, IDLE STOP) instead of booting a shut-down simulator or emulator
itself, so the device comes back through Stim's admission with this
workspace's Metro. Sessions, journals, logs, metro-sessions, allocations
and daemon files live there. The apple-runner build cache and device claims
stay shared. Leave AGENT_DEVICE_IOS_RUNNER_DERIVED_PATH and
AGENT_DEVICE_CLAIMS_DIR unset.
The workspace daemon exits after five idle minutes with no open session.
Without the override, direct commands use ~/.agent-device.
agent-device 0.22.5 deletes the journal on close, including when stim stop
closes an owned-device session. Its actions then disappear from stim logs.
stim worktree remove stops the daemon and removes the directory.
Hosted/stim-server sessions use their own state directory and need none of this.

  stim logs [filters]

Reads every *.ndjson file in the global workspace logs directory, merges them into one timeline
ordered by timestamp, prints what matches, and EXITS. The file set is
discovered, not enumerated.

metro.ndjson, client.ndjson and device.ndjson are size-capped. At about 8 MiB a file
becomes <name>.1, replacing the previous .1, and a new file starts. Queries read
both generations, so the oldest records drop off first. History and --since
reach back only as far as those records. A file written before the cap
existed can be larger; \`gc --dry-run\` reports each workspace's log size and \`gc\`
trims a file over 16 MiB to its newest 8 MiB in a workspace not in use
(\`guide cleanup disk\`).

EXIT 0 MEANS THE QUERY SUCCEEDED, whether or not records matched. A clean
\`stim logs --errors\` check requires exit code 0 AND no matching errors in
captured logs. A workspace that has never produced a timeline refuses with
STIM_NO_PROJECT instead of passing with an empty result. In a monorepo the
refusal names the nearest registered descendant app with logs, when there is one.

Once a timeline file exists, zero matches after filtering means STDOUT IS EMPTY,
exit code 0, and
one dim note on STDERR reading \`No matching log records in <logs dir>\`
(human mode only -- \`--json\` prints nothing at all, on either stream).
The only exit-1 paths are a malformed query and no project.

Device collectors and build records carry their named slot. Use --slot phone
for that slot's timeline; its launch marker cannot hide a sibling's errors.
Untagged legacy records belong to default. Metro/client records are shared and
usually untagged, so every --slot query includes them, windowed by that slot's
own launch and by bundles of the platforms it launched. When another slot's
relaunch hides a Metro error from the unfiltered query, --slot <name> for the
slot that printed it still shows it.

FLAGS
  --slot <name>   only this slot's records plus, once it has launched, the
                  shared untagged Metro and app client records (not the web
                  page's); default also includes untagged legacy records
  --source <s...>  metro, client, device, build, agent, maintenance, placement (one or more), or all.
                   gc alone reads the machine-wide gc log (GC LOG below);
                   builds alone reads the machine-wide build ledger (BUILD LEDGER below).
                   An unknown value is REJECTED rather than quietly matching
                   nothing.
  --level <l>      minimum level: debug, info, warn, error, fatal
  --since <d>      only records newer than this: 30s, 5m, 2h
  --grep <re>      only records whose msg matches this regular expression
  --tail <n>       only the last n MATCHING records (applied after filtering,
                   so --level error --tail 5 is the last five ERRORS)
  --errors         errors and fatals since the last marker (--ERRORS,
                   PRECISELY below). Capped at 20 printed records.
  --follow         keep streaming until interrupted (Ctrl+C is exit 0). Closing
                   its stdout also ends it with exit 0; on Linux, so does the
                   exit of the process that started it when stdout is a pipe.
                   It notices within a few seconds even when nothing new
                   arrives, except a closed stdout pipe on Linux whose starter
                   is still running, which it notices at the next record.
  --json           the raw records, one per line, so stdout is valid NDJSON;
                   parse it line by line, never as one JSON document. With
                   --errors, an Expo error record also carries context (see
                   THE RECORD).

Local follow uses filesystem change hints with a ten-second repair scan for
missed events or a replaced directory. Until a directory watch is available,
it retries and scans every 500 ms, with one recovery scan 500 ms after attachment.
On Windows a moved log directory can require the ten-second repair scan.
Expo context settling uses a timer only
while an error is pending; otherwise idle files are not repeatedly scanned.
Local agent actions also follow their state and claim directories, coalescing file
changes instead of re-reading every 500 ms while idle.
While following, hosted targets join and leave from local state notifications.
Missed notifications are reconciled about every 10 seconds. Active hosts still
serve bounded log queries.

--ERRORS, PRECISELY
  Level error or fatal, from metro, client and build, plus device records with
  event native_crash (app/device/time-correlated OS reports or fatal app console
  output), anr_kill (Android killed the launched app for an ANR) or app_error
  (plugin deviceLogErrors), and device records with platform web (the owned page's failed requests and
  browser errors, from stim web), timestamped after the
  marker that closes their window. Three rules, and a field test
  caught all three wrong at once -- it returned 3,004 iOS syslog lines on a
  healthy app while hiding a real startup crash.

  SCOPE. General device logs are NOT in the default scope. A device log is the OS talking:
  \`simctl log stream\` is predicated on the app's PROCESS, and inside that
  process Apple's frameworks log thousands of Error-typed lines (nw_socket,
  SecTrust, WebKit, CoreUI) that have nothing to do with your app. The proven
  ones are demoted to info by the collector, and iOS main-thread
  "Synchronous URL loading" performance diagnostics (Expo icons served by
  Metro raise them) and SwiftUI "Invalid Configuration" faults (the Expo dev
  launcher raises them for a duplicated server entry) to warn, so a launch does not count them as app errors;
  the scope rule covers the rest.
  The metro stream carries exactly one demotion of its own, and it is Stim's
  doing: the dev-client deep link \`ios\`/\`android\` open to wire the app to
  your port arrives inside the app as a link, and React Navigation logs at
  error that no navigator handled a NAVIGATE to \`expo-development-client\`.
  There is no such screen and there is not meant to be, so that one record is
  recorded at info -- it made every healthy cold launch report 1 error. A real
  unhandled NAVIGATE names a route your app has, and is still an error.
  A native crash can happen before JS or Metro exists. Confirmed native_crash
  records are included without admitting the rest of the device noise. Opt back in with
  \`--source device\` or \`--source all\`; a plain \`logs\` with no --errors
  has always shown everything. ON A PHYSICAL IPHONE opting back in buys less
  than it does on a simulator: the device console carries no severity, so
  \`--source device --errors\` there reports crash and refusal lines only,
  never a level. Read a phone's device records with a plain \`logs
  --source device\`.

  THE WINDOW. A marker closes the window for the sources it can speak for:
    a BUNDLE marker (src metro: bundle_build_done / bundle_build_failed, or
      Expo's "Bundled" / "Bundling failed" lines) is written when a bundle
      attempt FINISHES, success or failure. It resets METRO errors from
      before the attempt -- a resolve failure you fixed and rebuilt is
      history, and when bundles fail back to back only the newest attempt's
      errors are reported -- and nothing else. A failed attempt's own summary
      and details land at or after its marker, so they stay reported.
    a LAUNCH marker (src build, written before \`ios\` / \`android\` attempts
      launch) resets EVERYTHING in its slot except the web page's records. It
      precedes the tool call so an immediate native crash is not hidden by a
      marker written after the process died. Metro and client output names no
      device, so in the unfiltered query the newest launch of any slot resets
      it, and the newest bundle of any platform resets Metro errors; with
      --slot <name>, that slot's newest launch and the newest bundle of a
      platform it launched do. Metro records that name their platform (bare
      React Native bundle records; the "iOS Bundled" / "Android Bundled" /
      "RSC(iOS) Bundled" tag Expo prints for bundle markers, so a "DOM
      Bundled" line does not close a native slot's window) follow only that
      platform, and a slot query leaves out iOS or Android ones when it never
      launched that platform. A single slot that runs both iOS and Android still shares one
      window for untagged Metro errors.
    a PAGE-LOAD marker (the web_navigation record \`stim web\` writes for each
      load of the page's top-level document) resets only the page's records,
      those with platform web. It is written when the load starts, so a
      failure logged in the same millisecond belongs to that load, and so does
      anything the old page logs before it is replaced. Until the first page
      load is logged, the page's records follow the launch windows.
  A finished bundle is not evidence that the app which loaded it is fine.
  In the field case the app threw at 16:03:54 and Metro wrote its marker at
  16:03:55, one second later, because the bundler finishes accounting for a
  build after the client has already evaluated it. Under one marker for all
  sources that crash was reported as nothing at all. The cost of the rule is
  the safe direction: a client redbox that Fast Refresh already fixed keeps
  being reported until the next launch.

  RUN FAILURES. A run that builds or reuses an app and then fails before the app
  is running adds one build record with event run_failed, its code and the
  phase it failed in, so \`status\` and \`logs --errors\` agree.

  OUTPUT. Every logs command, including --errors and --follow, shows full captured
  error, component and native stacks, with no frame or message-length limit.
  --errors shows the first 20 matching error records, plus stack context.
  This record-count limit never truncates a stack. A footer reports hidden
  records; use its printed --tail value to include all records before grouping.
  To read the complete timeline without the default error-record limit:
    stim logs --source all
  This includes all sources, levels and retained history, not just the latest errors;
  add --since, --level or --grep to narrow it. --source all selects sources,
  not stack depth. For untouched captured records use:
    stim logs --source all --json
  Neither form can restore text the runtime truncated before capture.
  With --errors, an Expo error includes the code frame and stack lines Expo
  printed after it, in human and --json output, with or without --follow.
  Stim's own Metro records that land between those lines, such as bundle
  responses, do not cut the stack short. Human output joins the lines to the
  message. --json leaves msg as captured and adds them to the error record as
  a context array of strings; each record is still one line. --follow holds an
  Expo error until a 500 ms settle check adds no more of its lines, so
  it can print up to about a second after Expo does. Non-follow human output
  also shows bare React Native symbolication as separate context, because
  Metro does not provide an error correlation identifier. Context never
  changes the error count or adds records to --json. --json is never capped,
  and neither is an explicit --tail.

  In --follow mode the marker window is dropped -- every error arriving from
  then on is by definition after the last marker seen.

  \`stim status\` reports the errors of the same query and scope per
  workspace, as logs.errorsSinceMarker, so the two never disagree about
  whether this workspace is failing. It counts failures as the Stim Desktop and
  phone logs list them: a Metro bundle failure is one error, although it is a
  marker line, the error line and a failed bundle response in the log, so the
  count can be lower than the records this command prints.

THE RECORD
  { ts, src, level, msg } always. ts is epoch milliseconds; src is one of
  metro / client / device / build / agent; level is one of the five above.
  Optional fields:
    event    the producer's own event name (bundle_build_done, client_log, ...)
    stack    frames of { file, line, column, fn }, passed through as reported
    marker   true on the records that close an error window
    runId    the id of the stim invocation that wrote the record: STIM_RUN_ID
             when set to a valid id (letters, digits, . _ -, at most 64),
             else generated per run. Processes a command starts, such as the
             Metro supervisor and the collectors, keep the id of the command
             that started them. Debug records and the hello to stim-server
             carry it too, and stim-server puts it on its log lines.
    deviceTs Android logcat's original epoch milliseconds; ts is aligned to
             host time using a bounded clock query at each collector attachment
    clockOffsetMs the offset added to deviceTs; absent if the query failed.
             A collector_clock warning then says timestamps retain device time.
    collector_backfill_failed warns when historical launch logs could not be read.
             Launch verification remains unverified without that coverage.
             On Android, check that adb shell date works and retry the launch.
             If local device logs cannot start, the app keeps running and its
             launch remains unverified.
    collector_interrupted warns that capture of a simulator or emulator stream
             stopped and stimd restarted it (or could not). interruptedFrom and
             interruptedUntil bound the gap in ms; msg says why: stimd died, the
             logs worker failed, or the device was no longer owned and booted.
             The gap is then backfilled from the last written line: iOS from
             the simulator's log store at info level and above, Android from
             logcat's buffer for the app's current pid. Debug lines, evicted
             lines and an earlier pid's lines are lost. A physical iPhone
             console is never restarted (that would launch the app again); its
             helper keeps it running across a stimd restart, so only a console
             an earlier Stim ran inside stimd gets this record, which says its
             lines are lost. It is a warn, so
             \`--errors\` does not list it.
    collector_backfill_dedup_limited warns that a busy overlap exceeded the
             bounded deduplication window; duplicate records may remain.
             Different native timestamp spellings or clock alignments can also
             leave duplicate records.
    raw      true when the level was inferred from a line of text rather than
             reported by the producer (every expo-child and command-child
             record, and repack-child lines that are not Re.Pack JSON)
    cdpKey   optional web page-event key used to suppress previously recorded
             DevTools replay after reattachment. Events without a timestamp are
             preserved but can repeat after reattachment.
    context  --errors --json only: the code frame and stack lines Expo
             printed after this error, as an array of strings. Absent when
             there are none. Stim adds it at query time; it is not in the
             log files.

IOS BOOT RECORDS
Booting an owned iOS simulator writes records to the workspace's device.ndjson:
src device, platform ios, deviceId the simulator udid, slot when it is not
default, level info unless noted. They show in a plain \`logs\` and in
\`--source device\`, and never in \`--errors\`.
  event ios_boot, with phase:
    boot_requested      just before simctl boot; boot is adopted (a parked
                        simulator), created, existing (an owned simulator
                        that was shut down) or restart
    bootstatus_done     simctl bootstatus -b returned
    springboard_started SpringBoard finished starting; pid is its pid
    viewer_opened       the simulator viewer was asked to open it
    restart             warn: SpringBoard is not running after boot and the
                        simulator was shut down; Stim boots it once more
  event springboard_crash_reports, written before that restart and again if
    SpringBoard is still missing after it. files lists the SpringBoard-*.ips
    reports that name this simulator and were captured in the last ten minutes,
    copied from ~/Library/Logs/DiagnosticReports and its Retired folder into
    the workspace logs directory; level is warn, or info with an empty files
    when none matched. dropped counts matching reports that exceeded the limits
    below and were not copied; failure is the message of a write that failed,
    with the reports copied before it in files. macOS deletes the originals
    after about two days; Stim only reads that folder. It looks at the newest
    100 reports of at most 1 MiB each, copies at most 8 MiB per run, and keeps
    at most 40 in the directory.

SLIM SIMULATOR SERVICE RECORDS
While the device log stream of an owned iOS simulator that Stim slimmed runs,
Stim follows that simulator's launchd log. When the launched app's process
asks for a system service slimming turned off, it writes one record per
feature (or service label) per app launch: src device, platform ios, event
slim_service_denied, with service (the Mach service name), label (the
disabled launchd label), features (feature ids, empty when the label names
none), slimCategory (the profile category id), proc and pid. Level is warn
when the label belongs to a feature an app can depend on (push, StoreKit,
HealthKit...), and msg names the feature and the remedy. A label of no
feature, such as the lookups system frameworks make in every app, is level
debug with no remedy. Both show in a plain \`logs\` and \`--source device\`;
\`--level warn\` keeps only the warnings, and \`--errors\` never shows them:
  stim logs --source device --level warn --grep "slimming turned off"
Services the simulator runtime never has are not reported; only services of
labels Stim disabled on that simulator are.

Maintenance records use src: maintenance and appear in the plain timeline.
  stim logs --source maintenance
Add --errors to --source maintenance to show only maintenance_failure events;
failures before a later launch marker are hidden. Machine passes are reported in
status and in the cleanup log (GC LOG); this source reads workspace logs.

GC LOG
stim logs --source gc reads $STIM_HOME/gc/gc.ndjson from any directory: the
machine cleanup log. It has one gc_item record per item that a gc run or a
maintenance action cleared, kept or failed to clear, and the records of a
maintenance pass that are not an item: maintenance_pass (the summary),
maintenance_skip (a kept target and its reason), maintenance_failure,
maintenance_check (only with maintenance.logChecks) and, in report mode,
maintenance_action (a planned action). These carry runId, trigger
maintenance, via, mode, msg and event but no status, kind or label. The pressure ladder's actions are in
$STIM_HOME/daemon/daemon.ndjson and each workspace's metro.ndjson as
pressure_action records. It cannot be combined with other sources,
and --source all does not include it. --errors shows the failed items and maintenance_failure records.
Each record has src: gc, level (info, or error for a failed item), msg and
  runId    the stim invocation, or the maintenance pass id
  trigger  manual (stim gc in a terminal), desktop (STIM_DESKTOP_APP is set, so also a gc run through a stim-server Desktop started),
           or maintenance (budget in records written before the pressure
           ladder replaced the per-command budget)
  via      maintenance only: the command whose run started the pass
  options  gc only: level, and pressure when --pressure chose it
  kind     what the item was (the kind of gc --json results; maintenance
           also writes buildDirectory and dependencies)
  status   done, kept or failed
  label, id, path, bytes, detail
           name, identifier, absolute path when the item is one, bytes freed,
           and the reason a kept or failed item was left
  partial  true when a size walk timed out, so bytes is a lower bound
Records of one run share runId. See stim guide cleanup, WHAT WAS CLEARED.

DAEMON LOG TIMING
$STIM_HOME/daemon/daemon.ndjson keeps weeks: starts, exits, warnings, errors,
rung steps and pressure_action records of actions taken or failed.
daemon-recent.ndjson keeps days: ticks, other steps, engine pins, build
output deletions that freed nothing and planned actions that measured
nothing, once per target until the message changes. Each rotates at 8 MiB, keeping one .1 file. Each timed step writes
one debug record, event daemon_step, when it ends, whether it finished, threw
or was aborted, so a step that took hours shows where the time went. Fields: step,
startedAt (ISO time), durationMs, items (when the step counts any), outcome
(finished, threw or aborted), error (threw only, at most 200 characters), and
for a rung: rung and pressureLevel (the level the rung ran at). A loop's record falls
between its rung's startedAt and its end. Steps and what items counts:
  rung                          a pressure ladder rung; the actions it recorded
  idle_stage_candidates,
  stopped_output_candidates,
  dormant_candidates            the workspace and checkout evidence loops;
                                the checkouts visited
  collect_artifacts             the artifact scan of a dependency step; the
                                candidates and skips it found
  rank_dependencies,
  rank_source_dependencies      the dependencies ranked, and for the source
                                step also those kept
  plan_rung6, plan_history      the actions the plan returned
  dormant_dependencies          the dormant dependency step, when it runs (at
                                most hourly); the actions it took or kept
  build_end_measure             folders walked
Rung 1 adds ms per part: marksMs, queueMs (disk queue yields), emptyMs (finding
Cargo targets with nothing left to delete; empty counts them), ownerMs (git
reads of a checkout's owner), savedMarkMs, authorizeMs, measureMs, clearMs,
refreshDiscoverMs, refreshReadMs; targets, and slowestTarget and slowestRoot
with their ms. Rung 10 adds planMs (linked
worktrees) and sourceMs (main checkouts). A part that never ran is absent.
A step writes one record. A normal tick writes one (dormant_candidates), a high
one up to 16, a critical one up to 22; the dormant step adds ~7/hour,
build_end_measure one a pass. None alter a pass.
A step running 10 minutes writes daemon_step_running (warn; step, startedAt,
runningMs) every 10 minutes until it ends, as do the measure, booted_parked,
idle_stage, fingerprint_precompute and maintenance phases; they only log. A
shutdown past 10 awake minutes writes daemon_shutdown_timeout (waiting names what it
waits on) and is forced. With daemon.mode off, each loop while stimd stays up
writes daemon_tick_off.
On macOS, 2 checks (10 awake minutes) with no job of a libuv pool burst ending
write daemon_pool_stuck (warn; completed, pending) once: the pool takes
no work. A detached stimd writes daemon_pool_restart (error), ends with
SIGKILL; a new stimd or its unit takes over. It writes
daemon_pool_restart_held instead when attached, inside stim serve, or one
restarted in the last hour.
Each daemon_tick has phases (ms per pass) and tail, the ms of the work after
the passes: stateMs, pendingMs, pacerMs, snapshotMs, engineDirsMs,
engineCheckMs, updateMs; a part that rounds to 0 ms is absent. A main-thread stall of
1 s or more writes daemon_stall (info): stallMs, segment and segmentMs (the
marked code that held the loop longest, and for how long), next (the mark
after it), and cpuMs (the main thread's CPU meanwhile; near 0 means blocked in
the system or suspended).
A size walk that fails or times out adds one record, event size_failed (warn,
info when aborted),
from whichever process ran it, at most once per folder and reason every 6
hours across the home (daemon/size-failures.json), and once per cache and reason for the entries of a cache
being trimmed (with root, the cache); du failing on a folder that does not exist is not one. Fields: path, caller (the function that asked), reason (timeout with
limitMs, exit with status, signal with signal, aborted, error with code, or
no-output) and ms. A walk the walk claim kept from starting is not a failure.
A disk-usage failure record (*.failed.json) carries the same reason fields.
disk_full (warn): stimd, a stim command or a native build ran out of disk
(ENOSPC, EDQUOT); once per volume every 10 minutes across the home. Fields:
volume, operation (the event or command that failed), path, freeMb.
engine_switch_requested (warn for an older version): an engine request, in
the requesting home's log. Fields: setBy, request (dir, version or packages),
from, to, outcome (flipped, staged, refused, busy), downgrade, pinReason, requester (path and version of the copy
that asked, ppid, desktopApp and desktopVersion).
engine_switched (warn for a downgrade): stimd saw the engine switch. Fields:
from, to, build, and the pointer's setBy and pinReason.
Each disk-usage cache entry written after a walk also records walkMs, in milliseconds, from just
before the install signature and target reads to the end of the folder walk;
status --watch reads it.
When a report child's cleanup is refused (STIM_CLAIM_UNAVAILABLE) inside stimd, or a cancelled child whose identity
was not captured is killed after its cancel (POSIX), the daemon log also gets one info record, event
daemon_report_child_exited, when that child's own exit is seen. It never appears for a child that has not exited. Fields: pid, command (program and redacted, bounded arguments), cancelReason (timeout,
report_budget, abort, overflow, exit, close or unknown; report_budget is the report's own budget, abort is any
other abort), timeoutMs (when the call had one), spawnToCancelMs, cancelToExitMs (negative when the exit came before
the cancel), exitCode, exitSignal, refusal (unverified, did_not_close or descendants; absent when the cleanup was not refused),
killedUncaptured (true when the kill was sent), captured and captureReason.
It changes nothing a pass does.
report_child_left (warn, pid, command): a cancelled macOS ps listing or top sample still ran after its kill and was left.

BUILD LEDGER
stim logs --source builds reads $STIM_HOME/builds/builds.ndjson from any
directory: one record per native build run (ios, android or macos; compiled
here, offloaded or fetched from a cache; succeeded, failed or cancelled). It
keeps the newest 500 records, outlives the workspace that ran the build, and
is never removed by gc. It cannot be combined with other sources, and --source
all does not include it. --errors shows the failed runs. A record has
src: builds, event: build, level (info, warn for cancelled, error for failed),
msg and
  ts, startedAt   epoch milliseconds when the run finished and started
  id              the run
  project, projectKey, workspace, branch
                  project root, the project's key (equal across its
                  worktrees; absent in older records), workspace id and the
                  branch checked out
  platform        ios, android or macos
  scheme, variant, configuration
                  the iOS scheme when one was selected, the Android variant,
                  the build configuration
  placement       { where: local | offloaded, machine?, fellBack?, reason? };
                  machine is the build machine that compiled the app, and
                  fellBack with reason marks a build that considered
                  offloading and compiled here
  cache           { result: hit | miss | bypassed, source?: local | remote,
                  key, fingerprint, missReason? }
  durationMs, phases
                  wall time and milliseconds in each local phase (prepare,
                  cache-lookup, wait, prebuild, pods, compile, device,
                  install, launch)
  bytesWritten    bytes a succeeded local compile took from free space on
                  the volume of the project: free space before the compile
                  minus free space after it, two statfs reads and no
                  directory walk. Writes of other processes in that time
                  count, and a drop that is not positive records nothing.
                  Absent for a cache hit, an offloaded or failed build.
  compilerCache   { kind: xcode | ccache, hits, total } of a compile whose
                  compiler cache reported; absent for a cache hit
  gradleTasks     { total, executed, fromCache, upToDate } from Gradle's
                  "N actionable tasks" line of a local Android build
  offloadPhases   milliseconds on the build machine: sync, deps, prebuild,
                  pods, build, fetch
  outcome         succeeded, failed or cancelled
  failure         failed or cancelled runs: { code, message, remedy, phase }
  device          { name, runtime? } of the simulator, emulator or device;
                  never its serial or UDID
  loadPerCore     this machine's 5-minute load average per CPU when the run
                  started, to one decimal
  boot            { startedAt, loadPerCore } of the run's first owned
                  simulator or emulator boot: epoch milliseconds when it
                  started, once any concurrency.maxDevices wait was over,
                  and the load per core then. Absent when the run booted
                  nothing.
  stimVersion     the stim that ran the build
Records written before these fields existed lack loadPerCore, boot, projectKey,
bytesWritten, compilerCache and gradleTasks.
A run that stopped before it had an app to build (a refused flag, a missing
project) writes no record. Writing the record never changes the run's result.

REMOTE REQUEST RECORDS
A request to another machine that fails is a warn record with src: build in the
run's build log: remote_connect_failed { host, capability, ms, timeoutMs, msg,
code } (could not connect or say hello, e.g. "no reply in time" when the machine
did not answer hello) and remote_request_failed { method, ms, code, msg }.
Timings of requests that succeed are debug records (below).
stim-server writes to its service log (~/Library/Logs/Stim/<label>.log), with no
tokens or tickets, each of these lines starting with an ISO time: "request
failed method=<m> client=<device id> run=<runId> ms=<n> report=<target>
error=<code>" for an error reply (report only on desktop.reports.get; once a
minute per client, method, code and reason, ignoring its numbers), ending in
reason="<message>" for a build-busy or build-refused refusal; and "host_connect
... error=<reason_with_underscores>" when its connection to a hosting machine
fails; and, whatever debug.logs says, "build job cancel job=<id> client=<id>
reason=<why> silentSeconds=<n>" and "build job ended job=<id> client=<id>
code=<code> stopped=<why> exit=<n> signal=<s> claimsReleased=<bool>" (empty
fields omitted) for an offloaded build that is stopped or ends without an
artifact; a client that ends its build closes its connection, so why reads
connection-closed, as can a stim-server stop. With debug.logs on or STIM_DEBUG=1
for the server, every request and host_connect is recorded only in
STIM_HOME/logs/debug/server.ndjson. Request fields: method, client, runId, ms,
slow, steps such as whois and probe, report, error, reason (error message). slow
means 1000 ms or more; whois and probe time hello's Tailscale identity lookup
and host permission probe. Unknown method names are logged as unknown.
host_connect carries host, ms, connectMs and helloMs, or reused=true when an
open connection was shared. Errors still reach the service log as request failed
lines. Search the run id in both logs.

DEBUG LOGS
With debug.logs on or STIM_DEBUG=1 (stim guide settings), the CLI also appends
debug records to STIM_HOME/logs/debug/, outside any workspace, so stim logs does
not show them. cli.ndjson keeps days: run_start, run_end { exit, ms }, and
remote_connect and remote_request { ms, ok, code? } for requests to another
machine. cli-recent.ndjson keeps hours: exec { program, ms, ok, exit? } for a
child that failed or took 1 s, after an exec.start at 1 s (at once for a
synchronous child with a budget of 60 s or more).
  jq -c 'select(.event=="exec" and .ms>1000)' ~/.stim/logs/debug/cli-recent.ndjson
They carry no arguments, tokens or tickets.
On a build worker, server.ndjson follows each offloaded build by job id:
build.job.start, build.job.cancel { reason, silentMs, lastOutput, group: the
build's processes before the first signal }, build.job.signal, build.job.exit
{ code, signal, stderrTail: the worker process's last stderr lines } and
build.job.settled { claimsReleased }. lastOutput and stderrTail are free text.

TIMING TRACES
STIM_TRACE=<path> makes a stim command write a timeline of where it spent its
time, as Chrome trace events. Open the file in Perfetto (ui.perfetto.dev) or
chrome://tracing. Unset, nothing is written and no file is opened. There is no
setting for it, and the trace goes only to that file, never to stdout or stderr.
Use a new path for each command: the command you start truncates the file, and
the processes it starts (a Metro supervisor, collectors, a nested stim) append
to it.
  STIM_TRACE=/tmp/ios.json stim ios
The file is a JSON array with one event per line and no closing bracket, so
read it with JSON.parse(text.trimEnd().replace(/,$/, '') + ']'). Every event
has pid; spans have ts and dur in microseconds since the epoch. Events:
  command  one span named "stim <command>" with the exit code in args.exit
  exec     one span per child process. args.argv (or args.command for a shell
           command) has the values of secret-looking flags, credentials in
           URLs and token shapes replaced by [redacted], and the credentials
           of curl -u and security import -P; other short flags such as -p
           and -u are kept. args also has cwd, ok, exit and signal
  phase    the build phases of an ios, android or macos run on a
           "phases: <platform> build" track, named as in stats.json and the
           build ledger (prepare, cache-lookup, wait, prebuild, pods, compile,
           device, install, launch), and the steps of worktree warm
  span     fingerprint, wait for metro and carry ignored entries
  mark     instant events such as a fingerprint memo hit
Children running at the same time are drawn on separate tracks. A span still
open when its process exits is written with unfinished: true; a process ended
by a signal writes none. A trace holds
full paths and arguments, so treat it like a log.

Placement records use src: placement and sit in the run's build log
(build-*.ndjson), so a new run replaces the previous run's. A run writes one
record per decision it makes (a build that compiles and has a remote machine to
consider, or ios/android --remote auto|remote|remote-only), with event build_placement,
device_placement or placement_fallback. A cache hit, a project with no paired
remote machine and a named --remote target write none:
  stim logs --source placement
  stim logs --source placement --json
Fields: kind (build or device), platform, settings [{ key, value, from }] with
from flag, env, setting or default (remote.build for a
build, ios.remote or android.remote, plus remote.easFallback when it is on, for
a device), candidates [{ machine, code,
msg, detail?, warmth? }], choice { machine, code, msg } with machine local when the run
stays on this machine, and fallback { code, msg, machine? } when a remote machine that
was meant to take the run did not (level warn). The msg is the same text the
placement: and build: phase lines print.
A build candidate's warmth (artifact, checkout, dependencies or project) is what
it holds for the build; it ranks ahead of remote.machines order.
Candidate codes: accepted, unreachable, busy, disk, load, plugin-tools, version-mismatch
(detail lists the toolchain parts: xcode, arch, jdk, ...), no-matching-device,
declined, screen-locked, no-display, memory, no-capacity; with machine eas, why an EAS Simulator was not
used: eas-named-slot, eas-local-flags, eas-no-agent-device, eas-no-cli,
eas-cli-too-old, eas-session-busy, eas-metro-unreachable, eas-logged-out, eas-not-enabled,
eas-unavailable. Choice codes for a build: placed, named,
forced, this-mac-busy, this-mac-free, mode-off, local-selected, no-remote-mac,
unsupported; fallback codes: no-remote-mac-took-it, offload-failed, fallback.
Choice codes for a device: placed, sticky, this-mac-free, no-remote-mac,
device-count-unknown, no-host-admits, eas-fallback (machine eas). Machine names appear in these records;
they stay in the local logs. These records carry no tokens.

WHAT WRITES WHAT
  maintenance.ndjson   this workspace's maintenance actions, failures and explaining skips
  $STIM_HOME/gc/gc.ndjson  machine-wide, not in a workspace: what gc and
                       maintenance cleared, kept or failed, and each pass's
                       summary, skips and failures (stim logs --source gc)
  $STIM_HOME/builds/builds.ndjson  machine-wide: the last 500 native builds
                       (stim logs --source builds)
  $STIM_HOME/logs/settings.ndjson  one setting_changed record per change:
                       key, scope, target, old, new (absent when unset,
                       [redacted] when sensitive, [changed] for URLs and
                       commands), members (object settings: changed member
                       names, no values), source (cli, desktop,
                       remote <device>, stim command), pid
  metro.ndjson         the bundler, in every supervisor mode. Stim's
                       middleware adds one record per bundle request
                       (bundle_response_started, _progress, _finished,
                       _failed; _started carries the request's path and
                       query as url, which the next warmup prefetches)
                       and, on Expo, one per dev-client manifest
                       request (manifest_request_started, _finished,
                       _failed: debug level, with platform and requestId;
                       launch verification reads them as progress), and
                       an hmr_update debug record, at most once a minute,
                       when Metro pushes a Fast Refresh change to the app
  client.ndjson        in-app console logs and redboxes -- BARE PROJECTS ONLY.
                       In expo-child, repack-child and command-child mode
                       everything the dev server prints lands in
                       metro.ndjson, so \`--source client\` returns nothing
                       there.
  device.ndjson        the device-log collector uses \`simctl log stream\`
                       predicated on the app, or \`adb logcat\` filtered to
                       the app's pid. Experimental APKSim captures
                       stdout and stderr through the supervisor, including
                       the exit code or signal after both streams close.
                       Local iOS simulator capture starts
                       before launch; Android attaches once the pid is known
                       and reads buffered logcat records. This
                       is where a native crash that never reached JS shows up
                       -- and, on iOS, where every Apple framework running in
                       the app's process also logs, which is why --errors
                       leaves this source out unless asked (SCOPE). A VERIFIED
                       LAUNCH counts these records and prints one line:

                         launch      9 general device error-level records
                                     (not confirmed app errors); inspect with
                                     stim logs --errors --source device

                       The count does not attribute unknown OS errors to the app.
                       Known JavaScript errors also print individually: Android
                       ReactNativeJS records, and iOS com.facebook.react.log /
                       javascript records. These can interrupt a recommended
                       readiness wait even without a client or Metro copy.
                       Client and Metro errors still print individually.
                       A native app that loaded its bundle but reported app errors
                       ends with WARNING rather than OK. This does not change the
                       launch JSON or exit code: launched describes bundle/process
                       evidence, not a healthy UI. Inspect the errors and readiness.

                       Only human ios/android launch output previews up to
                       ten frames per error, component or native stack. App-source
                       frames take priority; selected frames retain captured
                       order, with an omitted-frame count. Escaped
                       component stacks print one frame per line. Long bundle
                       URLs are shortened and labeled unsymbolicated; shortening
                       is not source-map resolution. A Metro error body that an
                       Android DebugServerException embeds prints as the
                       error's message and import stack, not its JSON. This
                       preview does not alter logs or JSON (OUTPUT above).

                       Symbolication is best effort. Human launch and non-follow
                       logs queries ask the verified workspace Metro's /symbolicate
                       endpoint to resolve captured JS coordinates, with a 2s
                       request deadline and raw-coordinate fallback. Successful
                       launch context is retained separately under logs/error-context
                       so stopping Metro does not discard resolved evidence.
                       Expo code frames are attached; uncorrelated bare Metro
                       symbolication events remain separate. A component stack
                       never substitutes for a missing error stack. Historical
                       stacks need matching sources/maps, not a rebuilt bundle.

                       Cross-source copies combine only with matching error
                       title, stack location, compatible platform and timing.
                       Same-source repeats and raw JSON records stay intact.
                       Human queries may attach a correlated device component
                       stack to a selected Metro error, but never an unrelated
                       device error.

                       iOS simulator cold launch attaches app stdout/stderr and
                       passes Expo's initial URL directly. Fatal output is available
                       before delayed OS reports, which can take about a minute
                       or longer to appear; rerun logs --errors for those
                       before stopping or releasing the device. An OS report of an
                       abort carries the Rust panic messages (an Exact app) the app
                       wrote to stderr. Collection requires
                       this workspace's current launch and device ownership or lease;
                       afterward only already-captured reports remain available.
                       The app cache holds console files, so external STIM_HOME
                       paths do not violate the app sandbox. Crash evidence is
                       retained in workspace logs. --follow does not poll for
                       delayed OS reports.
                       Native iOS simulator reports match app ID, simulator ID
                       and launch time. atos resolves app addresses only after
                       the local binary UUID matches the report. Android reads
                       the crash buffer even when the app PID has exited. Java
                       traces remain readable; C/C++ resolution uses NDK tools
                       and matching local ELF build IDs. General OS noise remains
                       excluded from --errors. Full native evidence is in
                       logs --source device --json. Physical iPhone capture stays
                       console-only; missing reports or symbols are not proof
                       of a healthy app. No symbol downloads are performed.
                       Android may keep a crashed Java PID alive behind its
                       crash dialog. Fix the crash, then rerun stim android,
                       which force-stops that process before launching. Metro
                       reload alone cannot recover it.

                       The connection refusal \`TCP Conn ... Failed :
                       error 0:61 [61]\` (61 is ECONNREFUSED) is not even
                       counted. The app got its bundle over this workspace's
                       Metro and outlived the stability window, so it
                       recovered. A refusal before the
                       launch verifies still prints, as does every record on a
                       launch that does not verify, and the record stays an
                       error in device.ndjson either way; read it with
                       \`logs --errors --source device\`.

  ON A PHYSICAL IPHONE THE SAME FILE CARRIES LESS, and the difference is not
  cosmetic. \`simctl spawn\` is simulator-only and there is no devicectl
  console subcommand, so a device run reads
  \`devicectl device process launch --console\`, which connects the app's own
  stdout and stderr and nothing else. Stim launches it with
  OS_ACTIVITY_DT_MODE, which makes os_log mirror itself onto that stderr --
  without it React Native's own logging, which goes through os_log, would not
  appear at all. What the mirror carries, and what it drops:

    ts        KEPT   the device's own timestamp, off the mirrored line
    proc      KEPT   as name(pid), from the mirrored line, not a path
    category  KEPT   only when the logger has a subsystem; \`javascript\` and
                     \`native\` for React Native's own log calls
    msg       KEPT   a multi-line message arrives as separate records
    subsystem LOST   the mirror never prints it
    level     LOST   Default, Error and Fault all render identically, and
                     Debug is not mirrored at all

  So every device record from a phone is \`raw: true\` and \`info\`, except
  the lines that OPEN with a marker the runtime itself prints: an uncaught
  ObjC exception, a libc++abi termination, an assertion failure, or a Swift
  fatal error. The match is anchored, so an app logging ABOUT a crash stays
  info. devicectl's own \`ERROR:\` is read only on a line with no mirror
  prefix, because that is the only kind devicectl writes. Severity cannot be
  recovered, so it is not guessed. The NOISE_RULES that demote Apple's framework chatter key on
  subsystem and cannot fire either -- but they have less to do, because
  --console carries only the app's streams rather than every framework
  logging inside its process.

  \`log collect --device-udid\` WOULD carry all six fields, in the same NDJSON
  the simulator path parses. It is not used because it requires root
  (\`log: Must be root to collect logs from attached device\`) and produces an
  archive rather than a stream. Streaming with full fidelity needs
  libimobiledevice or pymobiledevice3, which are third-party installs Stim
  does not require. See appandflow/stim#179.
  agent                hosted and EAS iOS and Android command summaries are in
                       hosted-agent.ndjson. Agent input on the owned Chrome
                       page is in web.ndjson (\`guide web\`). For local
                       devices, Stim reads events.ndjson in session-journals/<id>
                       and legacy sessions/<name> under ~/.agent-device (or
                       AGENT_DEVICE_STATE_DIR) and workspace state directories.
                       An action is info (msg is the summary, e.g. "Tapped
                       (201, 731)"; event agent_action with command, session,
                       deviceId and details, and startedAt when agent-device
                       logged the command's start: ts is when it finished,
                       after any --settle wait); a failed command is error
                       (event agent_failed). A plain query includes them;
                       --errors only with --source agent or all. iOS and Android
                       journals need a live claim for the same state directory
                       and session name. Events before the claim are skipped.
                       APKSim uses its per-device journal directory. Legacy
                       iOS sessions match via runner.log and legacy Android
                       sessions need a live claim. A macOS session opened
                       with explicit --surface app matches its isolated
                       bundle ID and current launch (guide macos). App
                       switches, unrecorded opens and rotated event logs
                       clear that match; native screenshots are omitted
                       because their surface is not in the event metadata.
                       A session in an
                       unrecognized format yields one warn record
                       (agent_format_unknown) instead of its actions.
                       \`stim argent\` writes each iOS and Android call to
                       argent-agent.ndjson (agent_action or agent_failed with
                       startedAt, durationMs, command, platform, deviceId and
                       optional gesture). Argent's MCP calls on those
                       simulators come from its call log (ARGENT_MCP_LOG, else
                       ARGENT_HOME_DIR or ~/.argent, in Stim's environment):
                       one agent_action per call at its start, msg
                       "argent <tool>", no outcome or session. Direct
                       \`argent run\` calls are not recorded.
  build-ios.ndjson     the xcodebuild / gradle transcript at level debug, the
  build-android.ndjson extracted diagnostics at level error, and the launch as
                       a marker record. One RUN's worth: each build starts the
                       file over, so the first error in it always belongs to
                       the run that pointed you at it. A build from the API's
                       build() writes build-artifact-<platform>.ndjson
                       instead, so it never replaces a run's transcript.
                       A failed build also leaves a copy of its transcript next
                       to the log, named <log>.failed (build-ios.ndjson.failed);
                       the failure's log line points at it, and the next
                       failed build of that log replaces it. \`logs\` does not
                       read it.

  Only a dev server Stim hosted is captured. If you started the bundler
  yourself, the metro and client sources stay empty -- which is not a sign of a
  clean build. The device and build sources are written either way, because
  \`ios\` / \`android\` produce them.

  A collector is killed and replaced on the next \`ios\` / \`android\` run for
  that platform, and reaped by \`stop\`. When stimd restarts on another Stim
  build, it stops each simulator and emulator collector and the new stimd
  starts it again, so device.ndjson misses the lines the app logs between the
  two, about the time stimd takes to restart. The new stimd skips a collector
  whose workspace was stopped after the restart began, and notes it in its own
  log. One whose device or app is gone starts and then ends, as any collector
  does: device.ndjson records it as stopped or failed. A stimd attached to a
  command (CI, sandboxes) starts none and leaves them to the next detached
  stimd. A physical iPhone's console is not restarted, because that would
  launch the app again. It runs under its own helper process, which keeps
  writing device.ndjson while stimd restarts. The new stimd takes it over once
  the old one has exited: it waits up to 10 s for that, then tries again every
  second and logs once why it cannot yet, naming the claim and its remedy. The
  console does not hold stimd's restart.`,
};
