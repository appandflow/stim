export default {
  summary:
    'Typed lifecycle API: createStim, build, run, reload, stop, addWorktree, warmWorktree, removeWorktree, diagnostics, doctor, GC, settings, stats, logs, and cancellation; plugin list and test',
  body: () => `PROGRAMMATIC API

Install stim as a project dependency: npm install --save-dev stim.
Import { createStim, StimError } from 'stim'. Node 22.12 or later is required.

  const stim = createStim({ projectRoot: process.cwd() });
  try {
    const result = await stim.run({ platform: 'ios' });
  } finally {
    try {
      const diagnostics = await stim.diagnostics({ errorsOnly: true });
    } finally {
      const cleanup = await stim.stop();
      if (!cleanup.ok) throw new Error(cleanup.summary);
    }
  }

createStim takes projectRoot, optional absolute home and buildCacheDir paths, an
env object (default process.env) that Stim reads its settings overrides from
and passes to its child processes, onProgress({ stream, message }), and
admission ('command' by default, 'none' for a caller inside a Stim resident
process such as stim-server). message is an output chunk. Without onProgress,
operations write nothing to the caller's stdout or stderr, except a diagnostic
about an unresolvable stim-daemon claim. With admission 'command', start, build
and run refuse and start the home's daemon as stim start, ios, android, macos
and web do; previewGarbage and collectGarbage take the same refusals. The API never runs
the daemon's passes in the calling process. The home is fixed when the client
is created: home, else STIM_HOME from env, else the default home. All operations but collectGarbage run in the calling
process against the client's home and project and call the same lifecycle
operations as the CLI. None parses CLI arguments or changes the caller's
cwd/environment.
Custom Expo buildCacheProvider modules are not supported. Use EAS or a Stim
cache provider.

settings() returns the stim settings --json payload: every setting with its
effective value, origin and per-layer values. An invalid environment override
rejects with StimError STIM_BAD_ARG and its remedy. stats() returns the
stim stats --json payload with the last recorded agent-device and SwiftPM cache
usage instead of measuring them again.

setSetting(key, text, { scope?, signal?, beforeWrite? }) and
unsetSetting(key, { scope?, signal?, beforeWrite? }) share CLI validation and
return its masked JSON write result. beforeWrite(workspace) runs once after
resolving the target and before mutation or recording-lock waits; throwing
refuses the write. Server adapters use it to admit that exact workspace.
Later registry changes do not redirect the write or its returned setting.
Pending writes cancel. After commit, recording deletion finishes before the
promise settles, including when cancellation arrives during cleanup.

plan({ platform, slot?, signal? }) returns the configured ios/android/macos next-build
report, matching --plan --json, without building, launching or taking a device.
slot applies to ios/android. A predicted build refusal stays in the report;
a failure to produce a report rejects with StimError. Fingerprinting uses the
existing cancellable report helper. Native probes and cache downloads drain
before the report settles. Plans use the report budgets below. Providers must settle on abort;
cleanup exceeding 35 seconds refuses with STIM_CLAIM_UNAVAILABLE and retains
the download directory rather than deleting files a provider may still write.

doctor({ platform? }) and previewGarbage({ pressure?, measureBuildState? }) read reports in
process with a 60 second execution budget. They accept signal and attempt
owned cleanup before rejecting. Deadline expiry rejects with
STIM_REPORT_TIMEOUT; a caller abort rejects with STIM_CANCELLED. A thrown
onProgress callback cancels the report and is propagated unchanged.
If a child cannot be verified stopped within one second, cleanup refuses with STIM_CLAIM_UNAVAILABLE,
names the launcher PID and leaves what still runs untouched. On POSIX it first sends SIGKILL to a
cancelled child whose identity was not captured, never to its group. A launcher that exited before
identity capture finishes only once its process group is gone.
After a termination request, cleanup waits for a child to close, then for its
process group to exit: each wait is 5 seconds times the host's load per CPU,
from 5 to 15 seconds. Overall cleanup has a 35 second budget, including temporary-worktree
removal; unfinished cleanup returns STIM_CLAIM_UNAVAILABLE and leaves unresolved
resources in place. Credential refresh waits asynchronously and checks
cancellation before writing.
On Windows, report probes require the built-in Windows PowerShell for process-tree containment.
A probe's time limit counts only the probe itself; PowerShell's startup and exit each have their own 30 second limit.

repairDoctor({ platform?, signal?, beforeRepair? }) applies the repairs offered by doctor --fix,
then returns { report, exitCode }. A refused project repair sets exitCode to 1
without changing the caller's process exit code. Progress uses onProgress. Its
execution budget is 120 seconds; cancellation drains owned report resources.
Stop native builds in this checkout before requesting repairs. The source
checkout repairs (dependencies, Pods, prebuild record) need a terminal to confirm
each step, so repairDoctor announces them in its progress and runs none.
beforeRepair and beforeUnlock receive the resolved canonical project root before
mutation; throwing refuses the operation. Use them to reserve the actual project
when the client's directory is a subdirectory.
unlockDevice({ platform?, slot?, signal?, beforeUnlock? }) releases only the selected project's
leases in this client's Stim home. Other projects, platforms and slots are left
alone. Lock acquisition cancels; a committed lease release cannot be undone.

requestMachineAccess({ ticket?, signal? }) requests build and device-host access
from configured remote machines without granting capabilities or repairing project
state. It returns the iOS doctor report and records the completed project check
after owned cleanup. A supplied ticket encodes 32 random bytes; omitting it
generates or reuses a pending ticket instead of inheriting the process environment.
A person approves each capability on the worker. Execution has a 120 second
budget and cleanup uses the report's 35 second budget. Desktop requests access
only through its matching-home bundled server's private desktop-machine-access
subscription; cancellation waits for cleanup and reconnect never repeats it.

addWorktree({ path, branch?, commitish?, signal? }) creates a linked worktree as
the CLI's worktree add does, with git worktree add's path, -b branch and
commit-ish, and warms it. A relative path resolves against projectRoot. It
returns { exitCode, path }: the canonical path of the new worktree, and exitCode
1 when the worktree exists but its warm did not complete. Git refusing the
worktree rejects. Cancellation during a clone removes the half-made worktree and
the branch the call created. It shares warmWorktree's budgets.

warmWorktree({ signal?, beforeWarm? }) copies missing ignored state from the source
checkout into the client's linked worktree in process. It returns { exitCode },
0 or 1, without changing process.exitCode. Existing entries and tracked paths
remain untouched. Copies share a source read claim and hold an exclusive target
claim. beforeWarm(workspace) admits each canonical workspace in the resolved
warming scope before registration or copying; throwing refuses warming.
Progress uses onProgress. Cancellation drains the copy child before removing
its partial entry or releasing claims. Unknown cleanup retains those claims
and returns STIM_CLAIM_UNAVAILABLE with exact recovery paths. The execution
budget is 90 minutes; cleanup still has the 35 second budget above. The API
does not refresh the source or install dependencies; use CLI worktree warm
--refresh for that.

removeWorktree({ target?, force?, signal?, beforeRemove? }) runs the CLI's worktree removal
safety checks and cleanup in process. target defaults to projectRoot; relative
paths resolve against it. It returns { removed, exitCode } without changing
process.exitCode. removed is true once a linked Git worktree is deleted, even
if later branch cleanup fails. Source checkout environment cleanup can succeed
with removed: false and exitCode: 0. force has the same destructive meaning as
CLI --force. Cancellation stops pending work and waits for owned cleanup;
completed actions remain applied. It uses the report budgets above.
beforeRemove(workspace) runs for every canonical workspace in the resolved
cleanup scope before effects, including registered descendants and pending
branch cleanup. Throwing refuses the operation.

previewGarbage() stays read-only: the stim gc --dry-run --json report, at the measured
pressure level or at pressure (normal, high or critical). measureBuildState
false reports each worktree's buildState only from the disk-usage cache.
collectGarbage({ pressure?, signal? }) runs stim gc on this home's stimd at the
measured level or at pressure (\`guide cleanup\`), and returns { report,
exitCode }; exitCode is 0 or 1 and does not change process.exitCode. Past the
report budget it rejects with STIM_REPORT_TIMEOUT; the pass goes on. An invalid pressure or any
other option rejects with STIM_BAD_ARG.
The CLI's scoped-home rules apply.
deleteGarbageItem({ item, signal? }) deletes one item, for Stim Desktop's
Storage page, and returns { results, exitCode }. item is { kind: 'cache', dir },
{ kind: 'workspace-outputs' }, { kind: 'archive', id, part? }, { kind:
'watchman' }, { kind: 'gradle-daemons' }, { kind: 'runtime', id } or { kind:
'system-image', package }; the CLI has no command for it.

Items queue after pressure, before maintenance; none join.
Cache/archive estimates await physical removal: maintenance.pendingDelete.
Execution and cleanup use the report budgets above. Cancellation stops pending
lock waits and further actions; completed actions remain applied. An archive
whose history has started moving finishes publication before cancellation.
Unresolved owned cleanup rejects with STIM_CLAIM_UNAVAILABLE and retains its
actual ownership claims for recovery. Progress uses onProgress; GC does not
replace the caller's console methods.

doctor returns the doctor --json findings and metadata, with runningPath null
because the caller imports the library rather than executing a Stim CLI. It
never repairs the project. By default it does not record a check; record: true
registers a supported iOS/Android project and records the checked platforms only
after the report and owned cleanup succeed. Recording waits asynchronously for
the config lock, honors signal, and rejects unavailable state. Existing remote approval
checks can refresh their own pending credential records. previewGarbage returns the GC
JSON dry-run report; it never deletes or shuts down idle devices. Report reads
can refresh their own measured-usage caches. Supplying home or STIM_HOME retains
the CLI's scoped-home restrictions on machine-global resources.

logs({ tail, sources, minLevel, slot, since, grep, errorsOnly }) returns the raw
stim logs --json records, including native crash capture, agent actions and Expo
error context. It runs in process, with asynchronous chunked reads and bounded
record selection when tail is supplied. A new file generation gets a compact
metadata index; later queries reuse it and index only appended bytes.
Matching agent actions are also selected within tail; attribution still scans
each retained session generation to establish device ownership.
followLogs(options, onRecord) emits the requested backfill followed by new records
and returns a stop function. AbortSignal also stops the subscription.
An optional third callback, onBackfill(records), receives initial records instead
of onRecord. Its promise is awaited before reading another batch; with that
callback and no tail, the timeline is selected in batches of at most 500.
Appends still go to onRecord.
Agent attribution still retains its matching records during this initial read.
Local appends use filesystem hints with a ten-second repair scan; while a
directory watch is unavailable, attachment and reads retry every 500 ms.
Attachment also schedules one 500 ms recovery scan for watch startup.
Expo context uses a settle timer only while an error is pending. The separate
agent-action cursor and active hosted log queries keep their current sampling.

run takes platform plus its options:
  ios:     configuration, scheme, deviceType, runtime, simulatorApp
  android: variant, systemImage, deviceProfile
  macos:   remoteBuild, remote
  web:     headed (default false)
iOS and Android also accept slot, metroCheck, buildCache, remoteBuild, remote,
device, waitSeconds and easProfile. device: true auto-selects a physical device; a
string pins its UDID or serial. waitSeconds takes a whole number of seconds
above 0, such as 30.
waitSeconds: false refuses a full owned-device slot immediately; on a physical device
it bypasses another workspace's lease and can replace its running app, as CLI
--no-wait does. easProfile downloads an existing compatible development build;
it never starts an EAS build. iOS simulatorApp selects the simulator viewer.
remote selects the launch host using the CLI's existing placement and approval
rules; remoteBuild independently selects where compilation runs. macOS requires
a named hosting Mac; auto, eas and proxy are not supported there.
All methods accept signal. run builds, installs and launches. iOS and Android run
also accept recordedBuild: true, which installs and launches the app the last
build with the same scheme and configuration (or variant) recorded in this
workspace, without fingerprinting, building or replacing its JS, and refuses with
STIM_NO_RECORDED_BUILD when there is none. They also accept cleanAppState: true,
which before install uninstalls every other user app except XCUITest runners
(*.xctrunner) and clears the app's data
(iOS: defaults, data container and the simulator keychain; Android: pm clear),
whether or not the install is skipped, on a local simulator or emulator only: a
run placed on another machine or on EAS is not cleaned. Both refuse device, and
cleanAppState refuses a local simulator or emulator Stim does not own, with
STIM_BAD_ARG.
stim ci sets both; the CLI and the private Desktop transport set neither.
Web requires a running server, just like stim web.

build produces an artifact without acquiring a device, starting a runtime, or
stopping an existing session. Its result is inferred from platform:
  const result = await stim.build({ platform: 'ios' });
  console.log(result.facts.appPath);
  console.log(result.facts.links.workspace);

Successful builds include facts.links.workspace, an HTTPS link to this workspace
on this Stim home. Agents can share it with an already-paired phone or Desktop,
including when Desktop is not installed on the build machine. Opening it only
navigates; it does not install or launch the built app.

Build options:
  ios:     scheme, configuration, arch (arm64, x86_64, all), buildCache, remoteBuild, easProfile
  android: variant, abi (arm64-v8a, armeabi-v7a, x86, x86_64, all), buildCache, remoteBuild, easProfile
  macos:   remoteBuild
An iOS build targets the simulator and defaults to the host architecture in
every configuration; arch all builds every architecture the project lists. An
Android Debug build defaults to the host ABI while
optimizations.android.targetAbiOnly is on, the default; Release defaults to all.
macOS builds the configured Debug SwiftPM app.
Build results retain an owned appPath (iOS), apkPath (Android) or bundle (macOS)
inside this workspace. An iOS or Android build also records its app in workspace
state for recordedBuild runs; the last build per scheme and configuration or
variant wins. A successful build removes the workspace's other copies for its
platform that no recorded build points to, so a copy lasts until a build replaces
its record (for macOS, until the next macOS build) or the worktree is removed.
Copy or export a result you need to keep before the next build. easProfile downloads a
completed EAS development build instead of compiling; it never starts an EAS build.
A build leaves a running app's last build record and build log untouched; it
writes its own build-artifact-<platform>.ndjson. No distribution archive or web build
pipeline is inferred. Use buildCI from stim/ci to record the build and, with exportPath, export a portable artifact for your CI provider.

Unresolved native Metro cleanup keeps error.details.cause.retainedClaimRoots and
STIM_CLAIM_UNAVAILABLE even after cancellation. Web cancellation stops pending
browser-lock and verification waits. A new browser launch is accounted for and
stopped before cancellation finishes, or refuses with retained ownership when
cleanup cannot be confirmed.

run returns { platform, facts }. iOS facts include udid; Android includes
serial; both include bundleId, appPath, metroPort, cacheHit and launched.
macOS facts include bundle, bundleId, executable, pid, build and launched.
A hosted macOS result has a null local pid and preserves true or 'unverified'
from the host's launch evidence.
Web facts contain the owned browser's existing launch and page facts.
Do not interpret 'bundling' or 'unverified' as proven application readiness.

start({ remote?, resetCache?, waitSeconds?, signal?, beforeStart? }) starts or
reuses the managed dev server, using the same settings and ownership rules as
stim start. remote requests the configured public URL or tunnel. resetCache
restarts the server with a cleared transform cache. waitSeconds is a positive
whole number, defaulting to 60. The flat result is port, supervisorPid, mode,
logsDir, agentDevice and alreadyRunning.
beforeStart(workspace) runs once with the resolved app before usage recording
or effects; throwing refuses startup. Cancellation stops pending probes and lock
waits, then accounts for new children before returning. A verified supervisor
handed off to the workspace may remain running. Unconfirmed cleanup refuses with
STIM_CLAIM_UNAVAILABLE, taking precedence over cancellation or callback failure;
follow its remedy before retrying. Startup never retries automatically.

reload({ platform?, signal?, beforeReload? }) requests a JavaScript reload in
the live iOS/Android app (owned, on a physical device or in an EAS Simulator
session) or reloads the owned Chrome page. It returns the flat
stim reload --json facts: platform, deviceId, deviceName, appId (null for an
app Stim did not launch), metroPort, strategy, targets and reverseRestored. Choose ios, android or web when more
than one platform is live. A request does not prove completion; verify the UI
and inspect logs. A Metro broadcast can reach other connected clients.
beforeReload(workspace) runs once after resolving the workspace and before
usage recording or dispatch; throwing refuses the action. Reload uses the
60 second execution and 35 second cleanup budgets described above, including
STIM_REPORT_TIMEOUT and STIM_CLAIM_UNAVAILABLE. Cancellation stops pending
probes and dispatch, but cannot retract a reload already sent. It never retries.

stop({ slot?, beforeStop? }) returns { ok, outcomes, summary }. It acts on the
workspace, including resources from earlier runs. Use a dedicated workspace in CI.
beforeStop(workspace) runs once with the resolved workspace before teardown;
throwing refuses the operation.
From a child directory, start and stop resolve the enclosing supported app.
Cancellation drains the operation's owned work, a read kills its child
processes, and both reject with STIM_CANCELLED. Cancelling stop while it waits
for another native operation ends that wait. Once teardown starts, stop finishes
cleanup before rejecting with STIM_CANCELLED. Its config, workspace-state, and lease lock waits are asynchronous.
Stop with a fresh signal
after cancellation or partial failure. Always inspect cleanup.ok.

diagnostics({ tail: 200, errorsOnly: false }) returns { directory, records } from
the local timeline, even before a successful run. tail: 0 returns paths only.
It does not fetch remote logs or capture new crashes. Stim failures reject with
StimError carrying code, message, remedy and details (including the log path).
An exception thrown by onProgress stops further progress and propagates
unchanged: build or run is cancelled, and stop or a read
finishes its work first.

Normal ownership, device creation, cache locks and coordination remain active.
All concurrent artifact-cache writers must share the same coordinating home.
Do not point independent Stim homes at a concurrently writable shared cache.

The public entries are stim, stim/plugin, stim/ci, stim/ci/artifacts and
stim/cache-manifest (register, unregister, CacheEntry). stim/internal/* exists
for the bundled stim-server and CI runner and carries no compatibility, and so
do identity(), deviceTool(), requestMachineAccess(), deleteGarbageItem() and the
admission option, which serve Stim Desktop and stim-server.

Within 2.x, --json payloads, logs --json records and API results only gain
fields and enum values; ignore what you do not know. No compatibility covers
status --json and doctor --json maintenance and daemon, the per-workspace idleStage,
dormantStage, sourceDependenciesCleared and idleShutdown records, tutorial,
gitChip, agentDevice.stateDir, or paths and pids of Stim's own state (a device
lease's path and parsed, a build's waitingOn.path, gc --json lock path and pid).

PLUGINS

A plugin declares the kinds it implements and their integers in its
package.json, such as "stimPlugin": { "kinds": { "transport": 1 } }, and
imports only types from 'stim/plugin'; a runtime import of stim fails its test.
A cache-provider module exports createCacheProvider({ projectRoot, options, env })
and apiVersion (CacheProviderModule), a transport id and createTransport({ env,
options }) (TransportModule), and an agent driver id and createAgentDriver(input),
optionally client and recover(input) (AgentDriverModule). Stim checks the
package.json integer, not apiVersion, before importing the module.
The kinds are cache-provider, transport, agent-driver and project. Only
cache-provider is stable in 2.x; the others are experimental, and their
contracts and integers may change in a minor release. runContract(kind,
options) from 'stim/plugin' runs a kind's contract kit.

A project plugin's package.json declares one project type
(ProjectPluginManifest). The machine setting plugins turns plugins on: one
stim plugin add installed from npm, as <package>@<version> or by package
name, or a plugin directory by absolute path (a leading ~ is the home
folder). stim plugin add writes the entry. A @stim-cli/plugin-<name>
package may also be named by <name>, its short form. @stim-cli/plugin-godot
(godot) builds Godot games for Android, and macOS from 1.1.0;
@stim-cli/plugin-exact (exact) Exact apps for iOS; @stim-cli/plugin-nitro-ui
(nitro-ui) NitroUI apps. None ships inside stim. A package or short name with
no install is a rejected entry naming its stim plugin add command.

  stim plugin add @stim-cli/plugin-godot
  "stimPlugin": { "kinds": { "project": 1 },
    "project": { "id": "my-engine", "name": "My Engine", "markers": ["engine.cfg"] } }
  stim settings set plugins '["godot", "~/src/my-engine-plugin"]' --scope machine

A folder holding every marker as a file is a project root of that type:
worktree add and warm register it and status names it. Without targets it has
no platform, so ios, android, macos and start refuse with STIM_NO_PROJECT
naming the type; a root a bundled integration builds keeps its build and run.
id is lowercase letters, digits and hyphens, not a bundled integration's or an
earlier plugin's; name is one line; markers are 1 to 16 file names, no path
separator or glob. Detection, platforms and refusals read the manifest only,
and Stim rereads the list when config.json or a named package.json changes,
so stimd needs no restart.

project.targets.android declares the one build Stim runs for the type:

  "targets": { "android": { "build": { "output": "apk",
    "debug": ["godot", "--headless", "--path", "{root}",
      "--export-debug", "Android", "{output}"] } } }

stim android runs that list in the project root with no shell, installs the
APK written at {output} on the workspace's emulator and launches it as a
native process. The executable is an absolute path or a bare name on PATH,
and a .exe on Windows. {root} and {output} are whole arguments and the only
placeholders; {output} appears once. An optional release list serves
--variant release. No cache, no offload, and no physical or hosted device.
An unknown target key or field rejects the manifest.

kinds.project 2 adds project.targets.macos, the same command shape with
"output": "app". stim macos runs debug with {output} a path ending in .app in
an empty folder Stim owns, then re-identifies (<CFBundleIdentifier>.stim.<hash>),
signs ad hoc with the export's entitlements and launches it. Optional
resources ({ "<name>": "<text>" }, at most 4) go into Contents/Resources
before signing, {bundleId} replaced. release is checked, not built. No
cache or offload; --remote places the app like a Swift package's.
Package.swift in the folder keeps its Swift build.

kinds.project 2 adds an iOS target built by the plugin's module:

  "kinds": { "project": 2 }, "project": { ..., "module": "plugin.mjs",
    "targets": { "ios": {} } }

module must resolve inside the plugin directory. Stim starts a fresh worker
only for selected iOS (or module-built Android) runs, plans, builds, doctor
checks, offloaded builds
and the doctor and output members below. Discovery and
unrelated commands load no module. A built-in project
excludes the whole folder, including Android-only projects and macOS Xcode
containers. Stim skips loading if it cannot read project markers. Version 1 and
manifest-only Android targets still yield per operation.

createProjectPlugin(host) returns { ios }. Members return data or a Promise.
Only build and result are required; others have neutral defaults. build
names an absolute executable and gets scheme and arch (arm64, x86_64, all).
host exposes root, signal and exec(file, args, { timeoutMs, env }), which runs
in root without a shell and returns { code, stdout, stderr }. Stim owns the
simulator, build and launch. ios.cache and android.cache return a cache plan
(ProjectPluginCachePlan) that keys the app in this machine's cache; a fault
builds uncached. ios.offload sends builds to build machines holding an added
plugin's version. Its optional dependencies(pins) returns {} to request a
frozen JS install, { bun: absolutePath } to support Bun lockfiles too, or null
to skip it (the default). An added plugin keeps finding codes.
Startup and each member have separate 30-second limits. Module failures
report STIM_NO_PROJECT and name the plugin; stim doctor --platform ios loads
the module. On exit Stim ends the worker
and drains host.exec. The worker shares Stim's OS permissions. Directly
spawned children are outside host.exec cleanup.

kinds.project 2 also takes data Stim reads without the module: outputs, up
to 8 Cargo-shaped build folders ({ dir, beside: [1 to 16 files], deletedWhole,
notCopied, ownedEntries, keptFiles, unenteredDirs, notProfiles, useRecord }),
caches under the home folder that the disk ladder reports ({ inHome, label,
note }), and headroomGb ({ ios, android }). Stim reads them from each plugin
plugins turns on, and keeps the detection and outputs of its own plugins for
when they are not installed: the Cargo cleaner keeps a declared output whole,
warm leaves out one with notCopied, and discovery recognises their folders. A
folder of one that is not installed refuses with its stim plugin add command.

A 2 manifest may name module without targets.ios. The factory may return a
top-level doctor(), with or without ios: a stim doctor that checks a
platform the plugin serves there reports it, ios.doctor only an iOS doctor. Same 30-second
limits and code rule; never in a built-in project folder or for a machine
access request.

kinds.project 3 adds packageDependencies (1 to 8 npm names, one of which the
root's package.json declares) and ownedDirs (up to 4 root folders, such as ios
and android, that resolve to the project root). Under 3 an unknown key in the
project block rejects the manifest with stim engine update. The first plugin
whose detection matches a folder serves every platform there; a later one never.
Under 3, targets.ios.launch.arguments (simctl launch) and
targets.android.launch.extras (am start --es) are up to 16 static strings;
{name} is reserved. The launch record keeps them for revive. Arguments refuse
a hosted simulator.
Under 3, devServer { command, env?, ready: { path } } is the type's dev server:
stim start and debug launches run it in stimd's command-child mode ({root} and
{port} as whole arguments; {port} and {devServerUrl} in env values), ready
when GET path answers 2xx. A debug launch passes launch.devServerArguments or
devServerExtras with {devServerUrl}, after adb reverse on Android; a hosted
simulator refuses it. stim reload and --reset-cache refuse.
Under 3, deviceLogErrors { patterns (1 to 8 regexes), level? } marks matching
device log lines event app_error, shown by stim logs --errors and a launch.
Under 3, a targets.android without build is built by the module, as iOS is:
the factory returns { android } with build({ root, variant, release, abi,
env }) and result({ lines, exitCode, error }) giving { apk, diagnostics };
variantProblem, buildTool, cache and doctor are optional. The APK counts only after
exit 0. stim doctor --platform android runs doctor() then android.doctor.

The factory may also return outputUse(dir), the last use per Cargo profile
from the project's records ({ lastUse: { debug: ms }, recent }), and
cleanOutput(dir, { dryRun }), the project's own cleaner. Only for a plugin
plugins names, a cleanup pass (stimd or stim gc) loads the module in a fresh
worker per call: outputUse for a target/ holding the useRecord, cleanOutput
after a dry run for the idle declared output beside its project. Never in a
built-in project folder; any failure keeps the folder.
linkedOutputs() names the source checkout outside the project its builds use
and the build output they leave there: { checkout, dirs } (dirs relative to
it), or { unknown }. The dormant reduction deletes those folders once every
registered app linking there and the checkout are idle; an unknown link counts
as one to every checkout, a missing checkout as none.

godot runs that command with --export-debug, or --export-release for
--variant release. The project needs an export preset named Android in a
committed export_presets.cfg, with package/unique_name set and arm64-v8a on,
and rendering/textures/vram_compression/import_etc2_astc=true in
project.godot. The machine needs Godot 4 on PATH with the export template of
its version, and the Android SDK, JDK and a debug keystore in Godot's editor
settings. A release export signs with GODOT_ANDROID_KEYSTORE_RELEASE_PATH,
_USER and _PASSWORD from the environment (Godot 4.1 or later); without a keystore it fails and
Stim refuses it. Run Stim where project.godot is; stim doctor there checks
godot, templates, presets, frame pacing.

On the emulator, Godot 4.4 to 4.7 (same Swappy code; seen on 4.6.3 and 4.7) with
Forward+ or Mobile can show a black screen while Stim reports the launch alive
(godotengine/godot#121035, fixed in
4.8): set display/window/frame_pacing/android/enable_frame_pacing=false or use
the Compatibility renderer. There is no iOS target: Godot's official iOS
templates ship an x86_64-only simulator library (godotengine/godot#118161),
and iOS 27 simulators run arm64 only.

With @stim-cli/plugin-godot 1.1.0 or later, stim macos runs --export-debug
macOS: it needs a preset named macOS with
application/bundle_identifier, the same import_etc2_astc setting and the macOS
template. Its override.cfg resource gives each worktree its own user:// on
Godot 4.6 or later, which stim worktree remove leaves:

  ~/Library/Application Support/<CFBundleIdentifier>.stim.<hash>

  stim plugin add <package>[@<version>] [--json]
  stim plugin remove <plugin> [--json]
  stim plugin update [<plugin>] [--json]
  stim plugin list [--json]
  stim plugin test <plugin> [--json]

add takes the full npm package name, never a short name, and installs it into
$STIM_HOME/plugins/<package with / as +>@<version>/, read-only, with npm
install beside Stim's node and scripts off. A package that fails the plugin
manifest or module checks installs nothing (STIM_PLUGIN_REFUSED). It writes
<package>@<version> into plugins, in place of an entry naming the package, and
keeps one version per package. The package name and short name then name that
install. update moves to npm's latest, but keeps the installed version when latest speaks a kind integer
this Stim does not, and says to run stim engine update. remove takes any form;
with @<version> only that install. doctor reports an entry with no usable
install as plugin-ref and an install no entry names as plugin-install.

plugin list prints the plugins this Stim bundles (builtin:local and
builtin:tailscale transports, builtin:agent-device agent driver) and the plugins
cache.provider and plugins name, reading package.json manifests only. --json prints
{ api: { <kind>: <integer> }, plugins: [{ name, source:
'builtin'|'project'|'machine', kinds, selectedBy: [<setting>], accepted,
reason?, baseDir?, package?, version?, install?: 'npm'|'directory',
installDir? }] }; source is machine for a plugins entry. accepted is
false, with the reason, when the module does not resolve, declares another
integer, or breaks a project manifest rule. doctor reports the same as a
plugin-ref finding, and stim settings set cache.provider or plugins warns on
stderr and still writes the value.

plugin test takes a plugin directory or module path, a package installed in
the current directory, or builtin:local or builtin:agent-device, and runs the kit of
each transport, agent-driver or project kind the manifest declares. A project
plugin is named by its directory: its package.json is checked, and so is the
path of its module, which is not imported. It runs the
plugin's code as your user, with access to files, the network and other
processes; it is not a sandbox, so test only a plugin you trust. What it
isolates: the module loads in a worker thread, never in the CLI process; its
environment holds only HOME, PATH, STIM_HOME and STIM_AGENT_DEVICE_BIN, all in
a temporary directory with no tools, deleted afterwards and on interrupt (your
own variables are not passed to it, though the worker shares the CLI's process
and can still read them through the OS); its
output goes to stderr. A transport gets empty options; expose and unexpose are
not called. An agent driver gets a stateDir and claimRoot in that directory,
so start must refuse with agent-driver-unavailable. The env a runContract
caller gives is the plugin's whole process.env: env: {} runs it without PATH.
builtin:tailscale is not tested, because it reads and watches this Mac's
Tailscale, and a cache provider is not tested, because it runs in the calling
process: run runCacheProviderContract from 'stim/plugin' in its own tests. Both
refuse with STIM_BAD_ARG, as does a plugin that does not resolve. --json prints
{ reference, kinds, skipped: [{ kind, reason }], checks: [{ kind, name,
passed, error? }], passed }, and the exit code is 1 when a check fails.
`,
};
