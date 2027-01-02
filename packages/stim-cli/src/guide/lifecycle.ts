import { SIM_SLIM_CATEGORIES } from '../engine/simslim-data.ts';
import { slimmedFeatureNames } from '../engine/simslim.ts';
import { WATCH_CPU_STEP_PERCENT, WATCH_LOAD_STEP_PER_CORE, WATCH_MEMORY_STEP_MB } from '../status-watch.ts';
import type { GuideTopic } from './types.ts';

const HOSTED_RECORDING = (noun: 'simulator' | 'emulator') => `\
stim agent-device record start [path] (or stim argent screen-recording-start --output [path])
records the ${noun}; record stop (or screen-recording-stop) streams the video over RPC in chunks,
verifies its SHA-256 digest, writes it atomically to path (or ./recording.mp4) on this machine,
and acknowledges it so the host deletes its temporary copy. The host writes recordings only in a
session-private temp directory and cleans up any unacknowledged files on session stop. One recording
runs per session; a second start, a host output path, or record inside batch are refused. Artifacts
exceeding the 512 MiB transfer limit are deleted and refused.`;

const HOSTED_COMMANDS = (noun: 'simulator' | 'emulator') => `\
Any agent-device command and flag passes on this one hosted ${noun} except
these refused commands and inputs. Refused commands: install, reinstall,
install-from-source and uninstall (Stim installs and tracks the app), boot,
shutdown and close --shutdown (use stim stop), logs (use stim logs), trace
(writes host files), audio (host audio), doctor (host tools), prepare (host
helpers), replay and test (host scripts), clipboard (the ${noun} can share the
host clipboard), hover and viewport (web only), tv-remote (TV only), and
agent-device's client-side commands.
Refused inputs: host paths, launch inputs, client-chosen Metro addresses,
save-script, device or OS selection, recording repair flags and fullscreen
screenshots. Stim's Metro bridge already points the app at this machine's Metro.
Guarded commands: open and close take app ids only; screenshot and record transfer
artifacts back to the client; push takes <bundle id> <inline JSON object>; perf allows
only frames and memory sample; settings refuses host macOS permissions and takes app
ids only; artifacts takes no arguments. The hosting Mac needs agent-device 0.21.30
or later (or @swmansion/argent for stim argent); the client needs neither installed locally.`;

const lifecycle: GuideTopic = {
  summary:
    'The full worktree -> start -> ios/android -> logs -> teardown flow, with sections for builds, devices and flags',
  preamble: () => `ENVIRONMENT LIFECYCLE

For a native Xcode or Gradle app without React Native or Expo, read
\`stim guide lifecycle native-ios\` or \`stim guide lifecycle native-android\`.
The Metro and JavaScript steps below apply to React Native and Expo.

Two workflows share steps 2 through 6.

SINGLE CHECKOUT: work in place, on a branch, in one directory. There is no
step 1, and step 7 reclaims the environment without deleting the tree, which
stays because it is the source checkout. That directory is your workspace, and
no rule here about keeping the source checkout fit as a seed applies to it.

WORKTREE: the checkout you cloned is a seed. It stays clean and on the default
branch so every worktree warmed from it starts current. Here the source checkout
is infrastructure, not a workspace, and every rule below about its fitness as
a seed belongs to this workflow.

  # 1. Create a linked worktree, already warmed, with git worktree add's
  #    branch to create, path, and commit to start at; no other option of it.
  stim worktree add -b app/412 ../app-412 HEAD
  cd ../app-412

  # In a worktree made any other way, such as one a harness made, warm it:
  stim worktree warm

  # Both copy missing ignored state from the source checkout; neither
  # installs dependencies.
  # With Claude Code, stim doctor --fix in a terminal offers hooks that
  # make Claude Code create and remove worktrees with Stim.
  # In a monorepo, enter the app directory before starting the dev server.

  # Optional: bring the SOURCE CHECKOUT up to date first, then copy that.
  stim worktree warm --refresh
    lock        acquired
    checkout    main 3 commits behind origin/main -> fast-forwarded to 9f2c1a3
    deps        source /w/main: pnpm-lock.yaml changed -> pnpm install (41s)
    pods        source /w/main/apps/mobile: ios/Podfile.lock unchanged -> skipped

  # 2. Optional: the dev server, run by this home's stimd. Blocks until it
  #    is verifiably THIS project's, then hands your shell back. Step 3 runs
  #    this same start when the dev server is not running.
  stim start
    port       8082 (reserved)
    supervisor pid 41233

  # If stale Metro transforms or file-map state require recovery:
  stim start --reset-cache
  # Restarts only this app's verified owned Metro, retaining its port/devices,
  # with Metro's own reset (resetCache on a bare server, expo start --clear,
  # Re.Pack's --reset-cache).
  # That clears every store in the app's Metro config, including this app's
  # shared transform store, so other worktrees of the SAME app rebuild their
  # transforms too. Other apps and native build caches are unchanged.

  # 3. Owned device booted, native inputs fingerprinted, cached build
  #    installed (or built), app launched wired to port 8082, device-log
  #    collector attached.
  stim ios          # or: stim android
    device      stim-app-412 (iPhone 17 26.5) (BF2A..) booted (9s)
    fingerprint a3f9b1.. hit (2s)
    install     from cache (3s)
    launch      com.example.app (1s)

  # 4. Reproduce the affected behavior.

  # 5. Edit the JS. Fast Refresh applies it; no Stim command is involved.
  #    For UI work, wait for the expected UI and repeat the affected interaction
  #    on the reported device, using the existing automation session if any.
  #    Retain proof: a screenshot, recording, or relevant runtime output.
  #    See: stim guide lifecycle verification

  # 6. Pausing: dev server stopped, collectors reaped, owned device SHUT DOWN
  #    (never deleted), port freed. Coming back costs a boot, not a create.
  stim stop

  # 7. Remove this linked worktree and its environment. This also works for
  #    unwarmed worktrees with no Stim registry entry. Git-created branches stay.
  #    Run it from the worktree root: from an app folder such as apps/mobile it
  #    reclaims only that app and leaves the worktree.
  stim worktree remove

A React Native or Expo Debug \`ios\` or \`android\` run checks the reserved port before the device
or the build. When no healthy dev server of this workspace answers there, it
runs the same start as step 2: a dev server started outside Stim is reused, a
reservation held by a foreign process moves to a free port, and the budgets
apply. The run then reports \`devServer: { started: true, reason }\` in its
JSON, with reason "not running" or "stopped (idle)". When that start fails,
the run refuses with the start's own code (STIM_METRO_TIMEOUT,
STIM_SUPERVISOR_EXITED, ...) before any build work. Release builds and
\`--no-metro-check\` neither check nor start the dev server; hosted Debug iOS
refuses --no-metro-check with STIM_BAD_ARG. \`--remote\`
with eas or proxy starts it the way \`stim start --remote\` does. A named
hosting Mac keeps Metro local through links this machine opens; see hosted-ios. Step 2 remains useful to warm
Metro while other work happens.

Each time Stim boots an owned local simulator or emulator, it mutes it: iOS
simulators to volume zero through Xcode's devicectl, and Android 15 and later
emulators to media volume zero. The iOS mute runs once SpringBoard has finished
starting, because its startup resets the volume. A device that is already
running keeps its volume. Turn sound on
for one device with Sound (iOS) or Media sound (Android) in its Stim Desktop
options; the choice lasts until that device next boots. Android 14 and older images have no shell command that can
set media volume, so startup warns, as it does whenever a mute is not
confirmed. A hosted simulator or emulator on a named Mac is muted the same way
after the host boots or adopts it (best effort; a failed mute is not reported
to the client), and Stim Desktop's Sound options do not reach
it. Host volume, Android alarm and ringtone volumes and physical devices are
unchanged.

Repeat step 3 whenever a NATIVE input changes. A JS-only edit needs nothing --
that is what Fast Refresh over the running dev server is for. \`stim reload\` is
not part of the normal workflow. It is the explicit recovery path when Fast
Refresh cannot clear the current screen, and on Android after a failed first
bundle load. It reloads JavaScript and never restarts the app. Use \`stim
reload ios\` or \`stim reload android\` to select a platform when both owned
apps are live. With no owned launch recorded, it reloads the apps connected to
this workspace's Metro, such as one on a physical device (--device); an
Android phone needs its adb reverse. An app in an EAS Simulator session may not
connect to Metro through the tunnel; then reload finds no app and the way to
restart it is stim ios|android --remote eas.
The detected iOS Local Network
first-load remedy uses agent-device UI automation because no Metro peer exists
yet. It never builds, installs, boots, or cold-launches. It acts on a live app
on this workspace's owned local simulator or emulator, or on the apps connected
to this workspace's Metro, and refuses release builds, stopped or unowned
devices, a missing or foreign Metro, and an ambiguous no-platform request. Every reload goes over this workspace's Metro
websocket, on both platforms. It never reopens a development-client URL,
because that restarts the app rather than reloading its JavaScript.

Before sending, Stim checks that the app process exists. The iOS probe
(\`simctl spawn launchctl list\`) waits 5 seconds, scaled up with host load to at
most 30. When the device tool still does not answer, Stim sends the reload anyway;
\`STIM_RELOAD_PROBE_FAILED\` is then reported only if Metro finds no peer for the app after the reload fails.

An Android reload first lists \`adb reverse\` on each live owned emulator
launched against this Metro and re-applies the Metro port's reverse where it is
missing, and the same for each port reversed with \`stim ports reverse\`. adb ties a reverse to its transport, and a transport that drops and
reconnects comes back without it and without any error, which leaves the app
cut off from Metro and Fast Refresh. After restoring one, Stim waits up to 8
seconds, sending nothing, until the app on every emulator it checked is
connected again, then sends the reload once. A dev server that cannot name
its clients (bare React Native) gets a fixed 2.5-second wait instead. \`reverseRestored\` in the
facts names the serials it restored. \`stim status\` reports the same loss as
the android-reverse-missing issue.

How the message is addressed depends on the dev server, and \`strategy\` in
the facts reports which you got. Where Metro can name its clients, Stim
addresses every peer matching the platform and reports \`metro-websocket\`. A
workspace Metro serves one app, so those peers are this app on however many
devices are attached to that port, and \`targets\` says how many peers the request
addressed.
The bare React Native dev server cannot name its clients at all, so Stim
broadcasts: \`metro-broadcast\` means every app connected to that Metro
was sent a reload request and Stim cannot confirm \`appId\` was among them. Verify the UI on
\`deviceId\`; if it did not change, reload from the app's own error screen or
dev menu.

When Metro reports no peer for the app, Stim broadcasts a reload anyway before
giving up, because matching is best-effort and an unmatched peer may still be
this app. So verify the UI first: it may already have recovered. If it did not,
retry: a client reconnects every 2 seconds, which is also the Metro probe's timeout,
so a single miss can be a reconnect window rather than an app that never
connected. If it stays unreachable on iOS, an error in the first bundle leaves
the app without a packager connection at all, and no retry will make it a peer.
The command then routes the agent to the device's own controls in its existing
automation session: press the error screen's Reload button, or open the dev
menu and press Reload when no error screen is showing, and relaunch only when
neither is reachable. Stim does not take over that stateful session.

When Metro itself does not answer within the probe's 2 seconds, nothing is
known about the app. The command says to retry and check the dev server rather
than sending the agent to the device.

A successful reload confirms that the request was sent. It does not wait for
new JavaScript or observe the resulting UI. Verify the expected screen or
interaction on the reported device before claiming recovery; exit 0 alone
does not prove it.

An iOS simulator launch command has a 60-second deadline. This is separate
from bundle delivery and readiness verification: it gives CoreSimulator time
to accept the launch, not the app extra time to report readiness. A timeout
still fails the launch; Stim does not automatically retry it.

For an unverified local Android launch, follow the emitted device-specific remedy.
Only a dev client gets the Expo development-server picker step; a bare app
starts with the printed process restart.
If the app is stuck before loading its first bundle, restart its process with
the printed force-stop and launcher commands. Foregrounding the same process
does not restart initialization. Confirm the bundle request and expected UI.

Debug Android launches on an owned emulator that the run creates, or whose
adoption from the pool it finishes, get up to 60 seconds for bundle loading;
the verify phase names that budget. Existing emulators, remote targets, and physical devices get 20 seconds,
extended up to 60 while an Expo dev client's manifest request is pending or was
just served.
Bundle delivery still requires the usual stability or app readiness check;
an observed fatal error ends verification without waiting for the deadline.

ANDROID EMULATOR RESTARTS
  \`stim status\` resolves owned AVDs to their currently detected adb serial.
  Its Android JSON adds serial and state (detected, not-detected, missing,
  or unknown). Detection confirms device identity, not app health. Status
  reports a serial change without changing forwarding or restarting anything.
  Rerun \`stim android\` with the same build options in that workspace to restore Metro
  forwarding, then reopen agent-device on the serial that run reports.
  Other workspaces' simulators and automation sessions remain theirs.
  A local emulator boot reports observed warning or critical macOS memory
  pressure before starting. A timeout under elevated pressure gets one
  additional wait of up to 240 seconds only while the process this run
  started is alive. Stim keeps waiting on the same emulator; it never
  launches a duplicate. See \`stim guide errors STIM_NO_DEVICE\` for the
  wait windows, diagnostics, and recovery steps.
  On macOS, androidEmulatorApp "stim-desktop", the default while Stim Desktop
  is installed, boots owned emulators without a window and shows them in Stim
  Desktop; see guide settings. An emulator that is already running keeps its current
  display until it next boots.

DESTRUCTIVE COMMANDS -- ask the user first
  gc             deletes orphaned devices this Stim home created, tens of GB
                          (preview with gc --dry-run)
  gc --pressure critical  also empties every shared build cache Stim registered
  worktree remove --force discards uncommitted and untracked work

Permanent local deletion lives in exactly TWO commands: \`worktree remove\`
(the workspace you name) and \`gc\` (the machine). For a local device,
\`stop\` shuts it down and never deletes it (an owned iOS simulator first stays
booted for \`pool.bootedGraceMinutes\` when memory permits, \`guide lifecycle pool\`).
For a recorded EAS session,
\`stop\` irreversibly ends the session. Externally started servers are left
alone, even when they use the reserved port, and the reservation is kept while
one answers from the project. A dev server whose supervisor died is stopped
only when its recorded process identity still matches. There is no
\`--delete\` flag on \`stop\`.

STOP DURING A BUILD
  \`ios\`, \`android\` and \`stop\` take turns on the workspace's
  native-run lock. A command that has to wait says so on stderr at once and
  every 30 seconds:
    lock        waiting for \`stim ios\` (pid 41233, running for 12m04s) in this workspace to finish
  \`stop\` does not wait out a build it leaves with nothing to deploy to: a
  plain \`stop\`, \`stop --slot <name>\` for the slot the build targets, or
  for the workspace's only device. It asks that run to stop through the
  workspace state and, when the run is a CLI process, also sends it SIGINT,
  only after proving the run's recorded process identity. It waits up to 60
  seconds for the run to exit. The run stops its build tool, stores nothing from the
  interrupted build, and exits 130 with STIM_CANCELLED. A run that does not
  exit in time, or whose build tool outlived it, is refused with
  STIM_STOP_BLOCKED naming its pid and claim. \`stop --slot <name>\` while the
  build targets another slot that stays leaves the build running and stops
  the slot without the lock. A plain \`stop\` ends a recorded EAS session as
  soon as it sees the lock held: ending a billable session never waits on a
  build.

CAPACITY
  A booted iOS sim is roughly 1-2 GB of RAM, an Android emulator 2-3 GB. On a
  16 GB machine plan for 2-3 active environments. Nothing enforces this;
  \`stim status\` is how you check -- it reports every workspace on the
  machine, not just this one.

TWO REPORTS, TWO QUESTIONS
  "What is running" is \`stim status\`: live state, right now, including
  each running ios or android build's phase and time left (see
  \`guide facts status\`). One-shot status reads simulator state from the
  device listing a boot admission took in the last 10 seconds, when there is
  one that covers every recorded simulator, so it can lag a device that booted
  or stopped after that listing by that long plus the listing time; \`stim status --watch\` always lists itself. "How much the
  cache saved" is \`stim stats\`: aggregate counters for this project and for
  the machine, with a hit rate and an estimate of the time saved (see
  \`guide facts stats\`).

WAITING FOR A CHANGE
  To wait for a device, a build or a dev server instead of polling, run
  \`stim status --watch --json\`. It keeps running and prints one complete
  status payload per line: one at once, then one each time the payload
  changes, never two identical ones in a row. In a watch line, a usage
  figure repeats its value in the previous line until it moves by a step: an owner's cpuPercent ${WATCH_CPU_STEP_PERCENT} points, an
  owner's or environment's memoryMb and capacity.committedMb ${WATCH_MEMORY_STEP_MB} MB, and
  capacity.load as a whole until its loadPerCore moves ${WATCH_LOAD_STEP_PER_CORE} per core or its state changes. An owner's row
  changes as a whole, so its residentMb and processes update with it. A change
  in only a bookkeeping timestamp prints no line: each pullRequest.checkedAt,
  maintenance.lastChecks, maintenance.lastPass.startedAt and durationMs, and
  maintenance.running.startedAt. A line that prints carries their current
  values. It reacts to Stim state files,
  the EAS session ledger, git HEAD, index and ref changes in the worktrees'
  repositories, the exit of a recorded supervisor, Metro, build, browser or
  macOS app process (checked every 2 seconds), adb device arrivals and
  departures, and simulator boots, shutdowns, creations and deletions (from
  CoreSimulator's device set and metadata files, with a simctl check every 30 seconds), and
  recomputes every 30 seconds as a fallback. A log append updates the log-derived facts
  within about a second; device activity follows at most every 5 seconds. The
  first line does not wait for git: worktree git summaries can be null in it,
  and the next line carries them. Ctrl+C, SIGTERM or closing its stdout ends it
  with exit 0. On Linux, so does the exit of the process that started it
  when its stdout is a pipe. It notices within a few seconds even when
  nothing changes, except a closed stdout pipe on Linux whose starter is
  still running, which it notices at the next change.
  Without --json it reprints the human view on change.`,
  sections: {
    'native-ios': {
      summary: 'native Xcode project selection, process launch, cache behavior and current limits',
      body: () => `NATIVE XCODE APPS
Run from the directory containing the .xcodeproj or .xcworkspace. A Node
package.json is not required. Stim reads either project.pbxproj or the JSON
project.xcproj that Xcode 27.2 writes. React Native and Expo apps keep their
existing integration.

  stim worktree warm   # once in a new worktree
  stim ios --scheme MyApp --configuration Debug
  stim agent-device open <bundle-id> --platform ios
  stim stop

Use the project's actual scheme and configuration names. Shared Run schemes
select application targets; a unique application target can also use its
automatic scheme. A workspace owns its referenced projects. --scheme selects
an exact name; duplicate container/scheme matches refuse instead of guessing.
Without --scheme or ios.scheme, several runnable schemes select the shared one
with the exact name of the directory's only .xcodeproj, when it runs that
project; otherwise Stim refuses and lists the candidates.
--configuration overrides ios.configuration in .stim.json, then defaults to
Debug. Custom configurations such as Staging use the same path.

Native Debug, Release and custom configurations do not start or require Metro,
embed JavaScript, or swap a JavaScript bundle. The app is launched as a native
process and reports metroPort: null. launched: true establishes a live process;
verify the expected screen and interaction on the reported device separately.
After a native source edit, rerun stim ios. Read the printed diagnostic on
failure, and use stim logs --errors when it needs more detail.
The existing owned simulator, device lease, signing, log and teardown services
still apply. Stim does not change signing accounts or provisioning profiles.

A reusable artifact key includes the selected build configuration, source and
known dependency inputs, toolchain and build options. In a git checkout,
ignored files the project does not reference are not part of the key. Native
Release cache reuse does not depend on releaseBundleSwap. Xcode compilation
uses the shared compilation cache when the toolchain and settings support it.
--plan predicts this same local artifact without preparing dependencies or
choosing a device.

Inputs whose complete build closure cannot be established build locally with
artifact caching skipped. This includes project.xcproj projects, shell build
phases, custom build rules, C-family header graphs, Swift package graphs and
unresolved external input paths or compiler overrides. The miss reason explains
the exclusion. --plan refuses such a prediction; omit --plan to prepare and
build the app.

A compatible approved remote Mac can compile a native Xcode app with
--remote-build auto or --remote-build <name>. This first worker path requires a verified artifact identity
and all inputs contained in the repository and visible to git. Ignored or
external inputs keep the build here, and placement names the first one; their
bytes are never silently omitted. The common case is a Finder .DS_Store that a
global gitignore hides: delete it, or stop ignoring it, to offload. The worker
compares its own toolchain and compiler environment identity before compiling
and refuses, naming the differing parameter, so the build falls back here.
Worker source mirrors remove stale inputs, while Xcode compilation caches remain
in the worker's private Stim home. Physical builds stay local.

Native Xcode apps can install on an already approved hosting Mac with
process-mode support:
  stim ios --scheme MyApp --configuration Debug --remote mini-a --json

--remote auto skips incompatible hosts, but an existing session stays on its
recorded host until stim stop. Debug, Release and custom configurations use the
offered simulator architecture,
report metroPort: null, and close any previous session Metro bridge. Logs,
view/control, agent access and scoped stop use the existing hosted-ios services.
The host checks the current installed app attempt's process when Debug verifies
its bundle. Release and native process launches wait one second before
requiring a live process. A failed process query
is unknown; it does not establish a crash. Verify UI and interaction separately
from the host's live process evidence.

Unbounded native build offload, hosted --plan, eas/proxy devices and EAS artifact
profiles remain unsupported for native Xcode apps. These limits do not change React Native or
Expo support.

Copyable agent request:
  Run this native Xcode app with stim ios --scheme MyApp --configuration Debug
  --json. Verify its expected screen and interaction on the reported device,
  then stop only this workspace with stim stop.`,
    },
    'exact-ios': {
      summary:
        'Exact apps: building with exact.mjs, driving with Exact on the owned simulator, remote builds, worktree limits',
      body: () => `EXACT APPS
An Exact app (https://github.com/expo/exact) has exact.mjs next to app.json.
Stim serves it through the Exact plugin, installed once per machine:

  stim plugin add @stim-cli/plugin-exact

Until then, stim ios, stim android and stim start refuse an Exact app with
STIM_NO_PROJECT and print that command, so a CI host that runs stim ci build
on an Exact app runs it first. A build machine builds the app once its owner
runs stim plugin add @stim-cli/plugin-exact@<this Mac's version> there; one
without it is skipped with that command. Then
run from the app's directory:

  stim worktree warm   # once in a new worktree
  stim ios --json
  EXACT_SIM=<udid from stim ios> ./exact.mjs agent ios tree "screenshot out.png"
  EXACT_SIM=<udid> ./exact.mjs test ios
  stim stop

stim ios runs the app's own ./exact.mjs ios --no-install with EXACT_SIM set to
the workspace's owned simulator, installs the .app it reports, and launches it
as a native process without Metro (metroPort: null). --configuration Release
adds --release (Exact's shipping build; its first build takes minutes); any other
configuration and --scheme are refused. The build starts once Stim has booted
that simulator. Build-only runs (stim ci build) build without a simulator,
except for apps whose app.json declares native modules: Exact may run code on
a simulator to read them, so those are refused and build only with stim ios.
stim android and stim start refuse an Exact app with STIM_NO_PROJECT: the
plugin builds it for iOS only, without Metro; use Exact's own commands for Android.
Exact compiles incrementally in the checkout's target/ directory, so Stim keeps no
artifact cache for it; a one-line Contract edit rebuilds in seconds. target/
is build output: the dormant stage, the idle stage under disk pressure and gc
clear it from an idle workspace (never while another process, such as a shell or an exact.mjs
command, runs from or works in the app, nor on Windows), and the next build
then compiles from scratch. stim worktree warm copies .exact but leaves
target/ out: Exact fails every build in a target/ built at another path ("no
matching rustc unit dep-info"), so a new worktree's first build compiles in
full. Exact itself seeds that build with the registry crates this machine has
compiled (~/.cache/exact/apple-crates).

stim ios --plan (and Stim Desktop's Next build) predicts that build without
running it: fingerprint and cacheKey are null, cacheHit is false, missReason
is cache-skipped, bundleId is app.json's app.id, placement is this machine,
and buildPlacement names why a build that cannot offload stays here.
With ios.remote or --remote naming a hosting Mac, or auto picking one, placement
names that Mac; ios.remote eas is refused, as the run refuses it.

Hosted simulators: stim ios --remote <mac> builds here (or on a build Mac, as
below) with no EXACT_SIM, then installs and launches the .app on this
workspace's own hosted simulator on that Mac, like any app without Metro: view,
input, stim agent-device, stim logs and stim stop work as for other hosted
runs. Exact's own commands with EXACT_SIM drive only a simulator on this Mac.
An app whose app.json declares native modules cannot run hosted, since Exact
may run code on a simulator next to the build to read them: --remote <mac> and
remote-only are refused, and auto or remote keeps it on this Mac.

On this Mac, drive and test the app with Exact's own commands, with EXACT_SIM
set to the simulator stim ios reported. Without it Exact picks a simulator by its own
rule, which another worktree of the same app may be using.

Exact from before 2026-11-10 limits worktrees of an app. With an exact2 checkout
from before then, an app without its own Cargo crates builds in a workspace
Exact generates with crates named after the folder, while its exact.mjs asks
for the name it was created with, so a worktree of it needs the same folder
name as the checkout it was created in (otherwise "Cargo has no <name>-apple
target"). An app whose exact.mjs was written before then finds exact2 by a path
relative to the app, so a worktree at another folder depth than its checkout
needs EXACT2 set to the Exact checkout (otherwise "no exact2 at ..."). Stim
reports these Exact failures as they come.

stim doctor --platform ios checks what ./exact.mjs ios needs on this Mac,
where the launcher looks: Bun at the version exact.mjs pins or newer ($BUN,
else ~/.bun-<version>, else the Bun the launcher names: bun on PATH or the
creating Bun's path), the exact2 checkout EXACT2 or the launcher default names,
set up with Exact's setup, and rustup with RUSTUP_TOOLCHAIN or the app's Rust
toolchain and its aarch64-apple-ios-sim target. Each missing piece is a
finding with the command that installs it. Doctor reads files and runs only
bun --version, rustup and git; it never runs the app's code.

Remote builds: with paired build Macs (guide remote), remote.build and
--remote-build place an Exact build like any iOS simulator build; the build
machine needs the same plugin version this Mac has (stim plugin add there).
If the app declares JavaScript packages in package.json, include its lockfile
in the sync. The worker installs from the nearest lockfile in the repository
before building. It uses Exact's pinned Bun for bun.lock or bun.lockb, pnpm or
Yarn with --frozen-lockfile, or npm ci for package-lock.json. Missing lockfiles
and install failures report STIM_DEPS_FAILED when the build cannot fall back here.
The worker runs the same ./exact.mjs ios --no-install [--release] in the app's directory,
with EXACT2 at the worker's exact2 checkout for the app's commit (or at the
copy it places at the app's relative path to exact2) and no simulator, and this Mac installs the .app on its owned or hosted simulator;
nothing is cached. For an app whose app.json declares native modules, the worker
creates and boots a simulator of its own for the build, passes it as EXACT_SIM
for Exact's module roster read, and deletes it after. The app's relative path to
exact2 (the one its Cargo manifests use) holds a checkout of that commit inside
the worker's build area; for an app in a subdirectory of its repository, exact2
may sit at most one folder above the repository. The worker needs Exact's own toolchain: Bun at
~/.bun-<version>, rustup with the Rust version exact2 pins and its
aarch64-apple-ios-sim target, and the exact2 commit this app uses at
~/.exact/exact2/<commit> or ~/.exact/exact2/<the client's checkout folder
name>, set up with Exact's setup; the install command clones into
~/.exact/exact2/<commit> and fetches the commit from
the remote this Mac's exact2 checkout has it on, so a fork works. A machine that lacks one is
skipped and the placement line names the missing piece and the command that
installs it; stim doctor lists the same for each machine in remote.machines. The values of the settings app.json env declares travel with the
build: this shell's, else .env.local's, else .env's, as Exact reads them. These
build here: an exact2 checkout with local changes, an exact2 checkout that
shares no top directory with the app or whose folder name is not a plain ASCII
file name, an app in a subdirectory whose exact2 sits more than one folder
above its repository, and a repository-root app whose folder name is not a
plain ASCII file name.

Only iOS simulators, here or hosted, are supported. macOS, web, Android and physical devices
use Exact's own commands.`,
    },
    'nitro-ui': {
      summary: 'NitroUI apps: the plugin, its dev server and Fast Refresh, Release, the build cache',
      body: () => `NITROUI APPS
A NitroUI app has app.json and a package.json that declares nitro-ui-core.
This guide describes @stim-cli/plugin-nitro-ui 1.1.0. Install it once per machine:

  stim plugin add @stim-cli/plugin-nitro-ui

Until then, stim ios, stim android and stim start at the app's root refuse
with STIM_NO_PROJECT and print that command. stim status names the folder a
NitroUI project. Run Stim from that root; its ios/ and android/ folders
resolve to it. The plugin needs the app's dependencies installed with
bun install and a bun on PATH with Bun.JSONC. A hoisted nitro-ui-cli passes
stim doctor but fails stim start and Debug launches: the dev server needs
it in the app's own node_modules. iOS needs Xcode 27 or later. Android needs
macOS or Linux, the Android SDK and the NDK version pinned by the app.

  stim worktree warm   # once in a new worktree
  stim ios --json      # or stim android --json
  stim stop

A Debug run (iOS Debug, the default, or an Android debug variant) starts
nitro-ui start on the workspace's dev server port and passes its URL to the
app, which loads its JavaScript from it: a JavaScript edit reaches the
running app through Fast Refresh, with no new build, except an edit that
renders an SVG the app did not render before, since a Debug app reads SVGs
only from its own resources; run stim ios or stim android again for that one.
The launch verifies the app process and the server, not a bundle fetch. It
reports "native process (no Metro)" with metroPort null; stim status lists
the dev server as metro. stim start runs only the server and stim stop stops
it. stim revive does not restart it. stim reload and stim start --reset-cache
refuse. Use --remote local for Debug on iOS; a hosted simulator cannot
reach the dev server and accepts only Release.

On local devices, "NitroUI Renderer Error:" and "NitroUI Renderer Caught Error:"
lines appear in stim logs --errors. A verified launch warns about matching
lines already captured but still reports launched true. Hosted device logs
do not get this classification.

--configuration Release on iOS, or --variant release on Android, compiles the
JavaScript into the app and launches it without a dev server, so each edit
needs a new build. Release builds are not cached.

Other worktrees reuse Debug builds from this machine's cache. The key
includes native project and app.json modules inputs, including gitignored
files such as a secrets xcconfig, but excludes build outputs. iOS keys
SwiftPM pins, registries and mirrors, not the checkout-specific originHash.
Commit the Package.resolved the first iOS build writes, or each new worktree
builds once more. Builds run uncached outside Git, with GIT_DIR or related
Git redirection set, or with a native project outside the app folder. The
cache plan checks packaged SVGs under .nitro, not TMPDIR, and later plans
remove stale scratch from cancelled plans.`,
    },
    godot: {
      summary: 'Godot games: the plugin, Android and macOS exports, no iOS, doctor',
      body: () => `GODOT GAMES
A Godot project has project.godot. Stim serves it through the Godot plugin,
installed once per machine:

  stim plugin add @stim-cli/plugin-godot

Run Stim from the folder that holds project.godot; a project in a subfolder is
not found from the repository root. stim status names it a Godot project.

Before the first stim macos, check codesign/entitlements/custom_file in the
macOS preset: with App Sandbox off, Godot's macOS export deletes the file it
names when that is an absolute path, as the editor's file picker writes it.
Set it to a res:// path instead. The plugin builds for Android and macOS only:

  stim android --json   # Godot --export-debug Android, run on the workspace's emulator
  stim macos --json     # Godot --export-debug macOS, then run it
  stim stop

stim macos runs the game where the macos.remote setting places it; add
--remote local to keep it on this Mac. On another Mac its user:// saves last
only until stim stop. stim ios and stim start
refuse with STIM_NO_PROJECT: the plugin has no iOS target and runs no dev
server. Each run exports the project again with Godot's own command, with no
build cache, so an edit reaches the game on the next stim android or
stim macos. stim android --variant release runs --export-release and needs a
release keystore; the GODOT_ANDROID_KEYSTORE_RELEASE_PATH, _USER and
_PASSWORD environment variables work in every checkout.

Run stim doctor with no --platform in the project: it checks godot on PATH,
its export templates, the Android and macOS export presets, and the Android
frame pacing setting that leaves the emulator on a black screen with Godot
4.4 to 4.7. It checks only the targets export_presets.cfg has a preset for,
so a clean report on a project without a macOS preset does not mean
stim macos can export it. --platform takes only ios or android; the unscoped
run covers macOS.`,
    },
    'native-android': {
      summary: 'native Gradle app selection, hosted emulators, build-worker inputs and current limits',
      body: () => `NATIVE ANDROID GRADLE APPS
Native Android Gradle apps run directly with \`stim android [--variant freeDebug]\`:
no Metro, npm install or React Native dependency is required. The directory must
contain a Gradle wrapper and settings.gradle or settings.gradle.kts. AGP resolves
one application module and the exact variant (debug by default). Stim installs
one signed universal or matching-ABI APK on an owned emulator or leased phone.
Use \`--remote <approved-mac>\` or \`--remote auto\` for a hosted emulator; the host
must support native Android process mode. Multiple application modules,
density/split APK sets and EAS/proxy targets are unsupported. Set
org.gradle.configureondemand=false unless Isolated Projects is on, which
requires Gradle 8.11 or later; configuration cache remains supported.
Stim verifies the existing APK signature; it does not sign it.

  stim worktree warm   # once in a new worktree
  stim android
  stim agent-device open <package-id> --platform android
  stim stop

Use the app ID from the launch result. After a native edit rerun the platform
command. Read the printed diagnostic on failure, and use stim logs --errors
when it needs more detail.

Local APK caching requires project-scoped \`android.artifactInputs\`:
\`{"complete":true,"ignored":[],"outputs":["build","app/build"],"localFiles":["../signing/release.keystore"],"environment":["SIGNING_PASSWORD"]}\`.
complete promises a repeatable build from Git-visible source, declared ignored
files, exact local files and named environment values, with pinned dependencies
and unmodified pinned toolchains. Declare custom signing, JVM user.home, alternate
toolchain and external configuration inputs; arbitrary Gradle reads cannot be
inferred. Local files may be absolute or project-relative; absence is hashed.
Default debug keystores, JDK release, SDK version metadata, Gradle user properties
and init scripts also contribute. SDK directory paths alone do not change the
key; other local.properties contents do. Keys must be plain and unescaped, and
values must fit on one line; Java Properties escapes in sdk.dir values are supported.
Unsupported syntax disables artifact caching. The AGP SDK must match ANDROID_HOME.
Inputs are checked again after compilation; a change prevents publication.
Cached APK bytes, package, signing certificate and target ABI are verified.
A configured provider with a files capability shares the completed APK and
verification receipt. Stim checks the local cache first, verifies downloaded
bytes, then fills the local cache. Invalid shared entries are cache misses;
providers without files are skipped. Private input contents are neither logged
nor transferred. This contract grants no build-worker transfer access.
Without it, native builds remain uncached and Gradle retains its incremental and
task caches. optimizations.buildCache=false disables artifact reads and writes.
--no-build-cache skips reads and shared-build waits, but stores the fresh build.
Native Android --plan verifies the same key and cached APK without running Gradle;
unresolved ABI (including legacy unowned emulator assignments), missing declarations,
hosted placement and CAS setup refuse it.


Build workers require a project-scoped \`android.offloadInputs\` declaration:
\`{"complete":true,"ignored":["app/src/main/assets/generated.json"],"outputs":["build","app/build"]}\`.
Use \`stim android --remote-build <approved-mac>\` after reviewing this declaration.
Paths are exact repository-relative paths. complete affirms that Git-visible
source plus the listed ignored files suffice, including optional files; Gradle
DSL can read undeclared input without failing. Never list secrets or user Gradle
homes. External inputs, directory links, submodules and custom local.properties
refuse; an SDK-only local.properties stays local. Only declared directories
reported by AGP and previously produced by this worker remain warm, along with
worker project .gradle/.kotlin state. Undeclared bytes are removed. Gradle owns
incremental, task-cache and configuration-cache reuse. A transferred
android.artifactInputs declaration also lets the worker reuse verified APKs under
its own complete inputs: worker toolchain, signing files and environment values,
not the caller's. The returned fingerprint remains null; transfer digests never
become reusable APK cache keys. Workers with native-gradle-peer-cache can offer a
completed APK for declared source and resolved variant, ABI and build options,
rechecking current private inputs against the saved receipt at offer and fetch.
When this machine has a JDK, native-gradle-peer-jdk also selects that exact
JDK major for the private-input check. Older workers skip this lookup and use
normal build placement. A hit skips source upload and compilation even while that worker is busy or
this machine has room. A miss follows normal placement; older Gradle workers
still build normally. Off mode, explicit local builds and disabled remote cache
reads skip peer lookup. Hosts without native-gradle-build refuse before upload.

outputs must list every build directory of this build's projects that the build
creates: the root build directory and each module's, library modules included.
A remote build that creates an undeclared one fails with its name, and Stim
builds locally; add it to outputs. A buildSrc directory refuses before upload.
Included builds (includeBuild, such as a build-logic plugin build) and
externalNativeBuild staging (.cxx) are not reported by AGP and cannot be
declared, so a remote build that creates them fails and Stim builds locally.

Native Android \`--plan\` requires a complete artifact input declaration and does not execute Gradle; \`doctor\` reports native
prerequisites. \`reload\` refuses because the app has no Metro runtime. Re-run
\`stim android\` after an edit and use \`stim stop\` for scoped cleanup.`,
    },
    ci: {
      summary: 'Build an app once, then install it and run tests through stim ci with scoped cleanup',
      body: () => `CONTINUOUS INTEGRATION

Install app dependencies and platform tools first. Use a dedicated checkout:
cleanup stops that workspace, including resources created before a build fails.

  npx --yes stim ci build --platform ios --project ./app
  npx --yes stim ci run --platform ios --project ./app --timeout 1800 -- pnpm test:e2e

Or install npm install --global stim and use stim ci directly.
Platforms: ios, android, macos, web. Everything after -- is argv, not a shell.
Without --, run installs and launches the app, then stops it with exit code 0.
build is the only step that compiles (or restores from the cache, or with
--eas-profile downloads an EAS development build). It records the app for this
checkout, platform and selectors (iOS scheme and configuration, Android variant)
in workspace state under the Stim home; the last build for those selectors wins.
run never builds, fingerprints or replaces JS: it installs and launches that
recorded app as built and trusts it, then runs the test. A Debug app still gets
Metro from run. With no recorded build for the selectors, run refuses with
STIM_NO_RECORDED_BUILD and names the stim ci build command. Build and run must
share the Stim home (--home or STIM_HOME). macOS and web run unchanged: macOS
run builds the app itself.
Every iOS and Android run on this machine starts from clean app state, even when
the install is skipped: it uninstalls every other user app except XCUITest runners
(*.xctrunner), clears the app's defaults and data
container and resets the simulator keychain on iOS, and runs pm clear on Android.
A run that ios.remote or android.remote places on another machine or on EAS is
not cleaned. build always compiles on this machine and ignores remote.build. An
iOS build, and an Android Debug build, target this machine's architecture only;
when run can land on
another machine or on EAS, build with --arch all (iOS) or --abi all (Android).
Plain stim ios and stim android clean only a device they adopt.
build exports nothing unless --export <path> is given (an APK, or a tar.gz).
--artifacts selects a directory for result, test and diagnostic files; without
it none are written, no logs are copied and the action uploads nothing.
An explicit artifacts directory must be empty; use a new directory per run.
Stdout is one JSON result; progress and test output go to stderr.

Tests receive STIM_CI_PLATFORM, STIM_CI_DEVICE_ID, STIM_CI_APP_ID,
STIM_CI_METRO_PORT, STIM_CI_ARTIFACTS_DIR and STIM_CI_RUN_RESULT. The last two
are empty without --artifacts; otherwise STIM_CI_RUN_RESULT is run.json with the
exact public API result, whose facts carry the stable cache appPath. Use that target and check app
readiness; launched can still be bundling or unverified.

result.json preserves the test exit code even if diagnostics or cleanup fail.
Passing tests with failed cleanup return 1; timeout returns 124; cancellation
returns 130. Leave 70 seconds before the job's hard timeout for diagnostics and
stop. SIGKILL and runner loss cannot run cleanup. Stop shuts down owned devices;
it never deletes them.

GitHub-hosted jobs default to $RUNNER_TEMP/stim-ci/home and
$RUNNER_TEMP/stim-ci/build-cache, reused between steps in the job. Detection
requires GITHUB_ACTIONS=true, RUNNER_ENVIRONMENT=github-hosted and RUNNER_TEMP.
An explicit --home or STIM_HOME keeps the selected home and its normal cache
configuration; --build-cache or STIM_BUILD_CACHE overrides the cache path.
Self-hosted runners and local runs keep normal Stim configuration. Other
exclusive disposable providers can set their job-local paths explicitly.
CI=true alone does not change defaults, ownership or coordination. Persist only
cache artifacts, not state, claims or device ledgers. Independent homes must
not share a writable filesystem cache because its claims live in the home.

If the selected machine engine predates attached CI hosting, run refuses with
STIM_ENGINE_HOST_UNAVAILABLE. Run stim engine update to select a capable engine.
An attached host or CI job retains its engine build until it ends. Work on the
current engine defers its promotion while the host or job is active.

Concurrent CI jobs must use separate Stim homes when a job owns an attached daemon.

When Stim cannot verify that a Metro, tunnel or maintenance child and its
descendants stopped, or the server worker fails to confirm cleanup or is forced
to exit, it retains ownership claims and refuses new work in that home. Verify
the named process tree has stopped, then remove the exact claims
listed in the refusal. On Windows, a naturally exited Metro or tunnel leader
does not prove its descendants stopped, so this can require manual reconciliation.
An attached daemon killed unexpectedly, including during startup or forced
shutdown, also leaves claims for manual reconciliation.
When startup times out or is cancelled, Stim allows up to 10 seconds for the
daemon to clean up before forcing it to exit.

The programmatic API is import { buildCI, runCI } from 'stim/ci'. See its package
README for result types, cancellation, cache policy, and coordination findings.`,
    },
    'hosted-android': {
      summary: 'Android on a named approved Mac: strict placement, private Metro, status and stop',
      body: () => `ANDROID ON A HOSTING MAC

If Stim is not installed globally, replace stim with npx stim.

  stim remote add mini-a
  stim remote list
  stim android --remote mini-a --device-profile pixel_7
  stim status --json
  stim reload android
  stim stop

A person on the host approves device-host access, separately from build, read
and control. The setup in hosted-ios also serves Android. android.remote sets
a workspace default. eas and proxy remain backends. --remote auto, remote or
remote-only (or the same android.remote value) places automatically; see
hosted-ios for the shared policy. No flag or setting runs on this machine.

A named Mac is strict: refusal, unreachable, declined or failed preparation
returns STIM_HOSTING_REFUSED without fallback. --device with --remote
<machine>, a different recorded machine, a running local owned emulator in
the slot, and --no-metro-check for hosted Metro development apps refuse
STIM_BAD_ARG. Run stim stop before switching placement.
Unreadable android.host blocks only its slot; restore its recorded machine and
session from the host before stopping that slot.

--system-image and --device-profile select installed choices on the host.
When no image on the host matches and the host's android.installImages is
auto, the offer names the image to install; stim-server installs it with its
own ANDROID_HOME and sdkmanager before it creates the AVD, the client prints
\`image  installing <package> on <mac>\` and waits for it like any other
preparation. A host set to never, or one with unaccepted SDK licenses, no
cmdline-tools or under 8 GB free refuses with STIM_HOSTING_REFUSED naming
the command to run on the host.
The build targets the offered ABI and --remote-build independently selects a
compatible build worker. Stim builds before reserving, records the session as
soon as it exists, then delivers one App.apk. The emulator boots headless;
androidEmulatorApp is ignored with a note.

React Native Debug requires the local Metro supervisor. metro.publicUrl and metro.tunnel
are ignored with a note. Connections this machine opens to the host carry each
device connection from the host loopback bridge to local Metro; the host reverses the client's Metro port into that bridge on its exact
ledger-owned serial and sets debug_http_host to localhost:<clientMetroPort>.
Each run and stim reload android restores the reverse, including after a host
adb server restart. Reload broadcasts through the local Metro and never runs
adb against the host serial on this machine. Release variants skip Metro. Launch
is true only with client bundle evidence or a live host release process;
bundling requires a bundle request and unverified has no launch evidence.

Native Gradle apps use process mode for every variant. Native runs close any previous Metro bridge, launch the signed APK and require
a live app process for launched=true. --no-metro-check is allowed, and reload
refuses because there is no Metro runtime. Re-run stim android after an edit.
Hosted Android uses the same hosted-app-state liveness check and one-second
release/process wait as hosted iOS. Update older hosts to verify process state;
an unknown query does not establish a crash.
Native EAS/proxy targets remain unsupported. Build offload requires the complete
android.offloadInputs declaration; see stim guide lifecycle native-android.

Status adds android.host { machine, session, selected, agent, device: { name,
systemImage, api }, state } per slot. The public name is the profile and API
level, never the host serial or AVD name. ready, stopped and unverified are
session probe states; a conflicting local emulator remains visible with a
warning. A recorded placement keeps the workspace in use and blocks the supervisor's idle stop and device reclaim; maintenance.idleStopHours still stops it once the host confirms the session (guide cleanup, IDLE STOP).

stop and worktree remove wait for device-host.stop, park the host's eligible owned
emulator within pool.androidParkedMax (delete otherwise), close the Metro links and clear placement. stop --json reports
outcomes.device["android:host:<slot>"]. Forbidden or unknown-session also clears
placement; an unreachable host keeps it and fails cleanup. A clean host restart
leaves a ready session and its running emulator in place and the restarted server
resumes it, verified against its private ledger; a later reserve by the same client
adopts a compatible parked emulator with all third-party apps removed. A session the
restarted server cannot verify is stopped, or stays unknown when that is unprovable.
See hosted-ios for retention and eviction. JavaScript logs
arrive through local Metro.

AGENT CONTROL

Set hosting.agentDriver to auto, agent-device, or argent on the hosting Mac.
Commands mirror directly over stim-server's authenticated device-host RPC
connection (device-host.agent.exec), working identically over Tailscale and
local: LAN with no remote-config file, bearer token, or local driver binary
required on the client:

  stim agent-device open <packageId>
  stim agent-device snapshot
  stim agent-device click <ref>
  stim agent-device screenshot ./shot.png
  stim argent describe

android.host.agent in stim status --json provides driver, drivers and command.
The host verifies ownership and the exact ledger-owned emulator serial, isolates
each session's state directory, pins the serial (and ARGENT_ALLOWED_DEVICES for
argent), and kills any running child process on disconnect, stop, or revocation.
${HOSTED_COMMANDS('emulator')}

${HOSTED_RECORDING('emulator')}

Stim Desktop and the phone app view and control the emulator through this
machine's local stim-server relay, with an "on <machine>" label. Turn on Serve to
phones in Desktop and pair the phone with this machine, not the hosting Mac.
frames.subscribe and control.begin address workspace, platform android and
slot, including named slots. The host verifies its exact ledger-owned serial,
AVD identity and ABI before capture or input; clients never use that serial
locally. Capture uses the host's stim-frames helper and scrcpy server jar over
adb; stopping capture removes its jar and forward before emulator teardown.
Stopped sessions show a rerun remedy; unavailable hosts report why frames
cannot arrive. Replay (at/rate), duoFrame and physical hosted targets are
refused. Desktop hides local emulator windows, rotation, clipboard and emulator
options; touch, text and hardware buttons use the relay. Rotation and posture
are unavailable through the scrcpy path.

Reruns send only missing manifest and APK digests from the session-scoped blob
store. The host verifies reused bytes; each new attempt still installs the APK.
When an Android build ran on the hosting Mac's own stim-server, the host takes only
the single App.apk matching the client's manifest. The build and hosting approvals
must belong to the same client key. Handoff failure falls back to upload,
retrying a busy host for at most one minute.

stim logs, including --errors and --json, pulls native logcat records as src: device.
The host rechecks the exact ledger-owned serial and AVD name, resolves the app's
pid on each collection and also drains its last observed pid after a crash or
restart. A successful drain retires the exited pid. A failed pid lookup preserves
the checkpoint without querying logcat, so the next collection can retry.
If no pid was ever observed,
native logs cannot be attributed to the app.
PID-based logcat cannot distinguish historical reuse of an exited pid.
Queries use bounded logcat -d -v epoch -T <epoch> --pid <pid> output, a ten-second
budget, a persisted checkpoint and five-second overlap to deduplicate records.
Logcat retains a finite buffer; records already evicted or persisted beyond the
overlap may be unavailable. An oversized query retries the recent tail and writes
a device warning naming any dropped interval. Followers share a child-aware log
claim; install and stop cancel and settle the worker before native operations.
Stop copies logs once, after the host's final collection and teardown, bounded to
30 seconds with progress on stderr; Ctrl-C cancels the copy and keeps the placement. Collected logs
remain readable after stop.`,
    },
    'hosted-ios': {
      summary: 'iOS on a named approved Mac: strict placement, private Metro, status and stop',
      body: () => `IOS ON A HOSTING MAC

If Stim is not installed globally, replace stim with npx stim.

  stim remote add mini-a
  # A person there runs the stim setup command it printed.
  stim remote list
  stim ios --remote mini-a --device-type "iPhone 17 Pro" --runtime "iOS 27.0"
  stim status --json
  stim reload ios
  stim stop

The same setup serves macos --remote and macos.remote. Approval is separate from build, read
and phone control. Set ios.remote to the machine name for a default (machine scope for every app on this machine);
no flag or setting runs here. eas and proxy keep their remote backend meanings.
--remote auto (or ios.remote = auto / android.remote = auto) stays here when
there is a free concurrency.maxDevices slot (derived from RAM when 0) and platform cap slot (0 means
no per-platform cap), no device waiter ahead, normal host memory pressure, disk pressure normal,
and 5-minute load per core below server.maxLoadPerCore. Without remote.machines,
auto and remote are local and remote-only refuses with STIM_HOSTING_REFUSED. An unknown local device count also stays local; boot admission
still decides. The default without a flag or setting stays local. remote.devicePoolDisabled excludes
members from new automatic placement only; an excluded local member is never a
fallback. Existing sessions keep their owner and named placement bypasses the pool.
See stim guide settings remote for separate build/device membership controls.

--remote remote (or ios.remote = remote) skips that local check and asks the hosts
first, in remote.machines order; the simulator runs here only when none admits
it, with the same wait and EAS fallback as auto. --remote remote-only never runs
here and never joins the local queue or uses EAS. When every host that answered is
only full, loaded or short of memory, it waits for one to have room, polling every
5 seconds for --wait seconds (default 600) and printing one placement line; --no-wait,
--wait 0 or the end of the wait refuse with STIM_AT_CAPACITY. When no host can ever take
the run (none configured, unreachable, declined for another reason such as paused),
it refuses at once with STIM_HOSTING_REFUSED, naming each skipped host and its reason.
--plan never waits. It prints the same STIM_HOSTING_REFUSED, or a STIM_BAD_ARG naming
an invalid remote.build or STIM_REMOTE_BUILD.
Excluding local in remote.devicePoolDisabled has the same effect on auto and remote.

Otherwise Stim asks every approved remote.machines host in parallel, skipping
one that tailscale status reports as running an OS other than macOS, with a
3-second probe timeout and this run's model/runtime or image/profile selectors.
A compatible choice, no declined reason, normal memory pressure, available
capacity and a load per core under the host's own server.maxLoadPerCore are
required (a host that reports no limit uses this machine's). With a free local
slot, a host with unknown load is skipped under auto (remote admits it); with a full cap or a queue ahead, an
admitted host with unknown load is allowed. Admitted hosts are tried in order:
the host named by the build preference (flag > STIM_REMOTE_BUILD > remote.build)
when it names a machine, then remote.machines order, so the first listed host with
room fills before the next gets a run. Load and free memory do not rank hosts.
Automatic build offload resolves later, after the device architecture is known.

When no host admits and this machine is at its concurrency.maxDevices or per-platform cap (or runs
are queued ahead), remote.easFallback (default false; EAS Simulator is billed)
runs the device on an EAS Simulator exactly as --remote eas would: the build
stays here, nothing starts an EAS cloud build, stop ends the session, and
status reports it under remoteDevices. A busy machine with a free slot never uses
it. Before choosing it Stim checks, without starting a session, that eas-cli
has simulator commands (and 22.2.0+ for --device-type), eas
simulator:availability says this project's account can use it, agent-device
is on PATH, the slot is default, no --runtime, --system-image or
--device-profile flag is given, no EAS Simulator session of this workspace runs
another platform or model, and a Debug run's Metro is reachable (not
metro.tunnel off; on an Expo tunnel, run stim start --remote first). A recorded
EAS session is not sticky: once this machine has room, auto runs here and the
session bills until stim stop or remote.easMaxDurationMinutes. If any check fails, or the
setting is off, auto runs here and may wait in the existing FIFO device
slot queue; --no-wait and --wait 0 refuse with STIM_AT_CAPACITY (remote-only has no local queue and waits for a remote host instead, as described above). The placement
line explains the decision, the skipped hosts and why EAS was not used
(machine "eas"). JSON progress goes to stderr.
The same decision, with a reason code per host, is a src: placement record in
stim logs (stim guide logs).
A recorded hosted session wins over load; a live local owned slot stays here.
A stopped recorded session places again; unreachable or unknown sessions refuse.

A reserve refusal after a successful offer can race with another run. It fails
with STIM_HOSTING_REFUSED naming the host and asking to retry. Stim does not
try the next host or local placement after the build has targeted that host's
architecture, and never falls back once a hosted session exists. A named machine remains strict. --device
cannot combine with --remote auto, remote or remote-only, and a --device run ignores ios.remote and
android.remote. eas/proxy placement is unchanged; macOS placement follows macos.remote (stim guide macos).
--simulator-app is honoured locally with auto and ignored with a note on a host.
Placement measures budgets without reclaiming; only a new local run reclaims.
Android --remote <machine> uses an owned emulator on that Mac; see hosted-android.

A named Mac is strict: STIM_HOSTING_REFUSED names its reason; nothing boots
here or elsewhere. --device cannot use a hosting Mac, and --simulator-app
refuses. The host boots headless and ignores this Mac's iosSimulatorApp setting.
--slot, --device-type and --runtime select the hosted simulator; --scheme,
--configuration and --eas-profile select the app as usual. The build targets
the offered simulator architecture, not this machine's. --remote-build remains
independent and selects a compatible build worker for a cache miss.

The host's own owned devices count toward concurrency.maxDevices and its per-platform cap
(concurrency.maxIosDevices, concurrency.maxAndroidDevices; macOS apps use concurrency.maxMacosApps).

Each record in stim pairings --json carries kind (phone or desktop for
a pairing from stim pair, build-client, device-host-client, test-client or
settings-client), access (view, control, build, run-devices, test or settings),
owner (this-machine for a phone or desktop, theirs-running-here for a machine
client) and keyFingerprint, the client key all of one machine's records
share. clientApp and clientVersion are the app and version the client named in
its last hello, shown once it has connected; a pairing is desktop when
clientApp is Stim Desktop or Stim Dev and phone otherwise. They are display
only and never change access. A person on the host renames a record
with stim pairings rename <id> <name>; the client sees the name on its
next connection, and its access does not change. An entry of a registry file
that this stim-server cannot read is never dropped: every write keeps it as the
text it had, it grants nothing, and devices --json lists it in unreadable as
{ file, index, id? }. A file with a registry version newer than 2 is listed as
{ file, version }, its records are not read, and writes to it are refused.
Rename, grant and revoke refuse an unreadable id; the person edits the file.

The host's person sees Hosted here rows in stim pairings; --json adds
hostedSessions beside devices. Rows show client, platform, device, installed
app, state and since, newest first. Plain stopped sessions are omitted;
parked and unknown sessions stay visible, with parked rows using the parking
time. An unowned active session reads unknown on this server.
Loopback device-host.sessions takes no params or {} and returns { sessions };
rows carry id, client { id, name }, platform, device and app (nullable), state,
parked, since (ISO), and workspace. device-host.sessions.stop takes { session }
and returns { id, state: stopping | stopped }, stopping any client's session
through the existing stop path. Both require an authenticated local Desktop
control connection; read-only local connections, phones and tailnet clients
get forbidden. An absent session id gets unknown-session; stopped is
idempotent. The approved-client device-host.stop still stops only its own
sessions.


Stim builds or fetches before reserving, records the session immediately, then
uploads the app on every run. React Native and Expo Debug keep Metro here; the supervisor keeps
authenticated connections open to the host, and the host pairs one with each
connection the simulator makes to its loopback-only bridge. The host never
connects back to this machine.
For an Expo dev client the bridge listens on this machine's Metro port, because
the dev server writes that port into the manifest's bundle URL. When this run
starts Metro, it asks the host and picks a port free on both Macs, moving the
recorded port if the host uses it. A running Metro or a metro.port pin on a port
the host uses refuses before the build: run stim stop, then stim ios --remote
<machine> without stim start, or pin a port free on both Macs.
No start --remote is needed; metro.tunnel and metro.publicUrl are ignored.
Debug requires a running supervisor and a host stim-server that support these
links before reserving a simulator. --no-metro-check refuses with STIM_BAD_ARG for hosted Debug runs.
If its supervisor is missing or older, run stim stop; stim start, then retry.
Non-Debug runs skip Metro. Launch is unverified until this workspace's Metro
provides bundle evidence, or the host proves a live release process. Native Xcode
apps use process mode in every configuration and require no Metro; see native-ios.

A rerun on the same named Mac reattaches and delivers a new app attempt. A
stopped or missing session is replaced; an unreachable or unknown owner refuses
replacement. Switching between this machine and a hosting Mac, or to a different
hosting Mac, refuses for that slot: run stim stop first.
Status adds ios.host { machine, session, selected, device: { name, runtime },
agent, state } per slot. A shutdown local simulator is replaced in status; a
booted or unknown local simulator stays visible alongside ios.host with a warning.
The default slot appears only in ios, never in slots[]. No host UDID enters local device state or
status. Hosted ios --json results use udid: null and the actual simulator name as
deviceName; host.agent.command addresses the hosted app. Ready is normal;
stopped has a rerun hint; unknown or unreachable is
unverified. A host server restart leaves ready iOS and Android sessions running and
the restarted server resumes them once their ownership claim is provably free: the
journal stays ready, the simulator or emulator stays booted, the Metro bridge listens
on its recorded port again and the agent-device grant keeps the same token, so the
Metro links and remote config of the client keep working and a rerun reattaches. A
session whose device is not verified as the recorded, ledger-owned, running one is
stopped, as are sessions with an install in flight at shutdown, revoked sessions and
macOS apps. An install a restart interrupted is marked unknown for that attempt only.
A session whose owner is still held by a live process stays unknown until explicit stop.

stop and worktree remove wait for the host to stop, park its eligible owned
simulator within pool.iosParkedMax (delete otherwise), close the Metro links and clear placement. stop --json
reports each hosted slot under outcomes.device["ios:host:<slot>"], retaining
local device outcomes and successful siblings when another slot fails. Revoked or
missing sessions clear placement too. An unreachable host retains placement
and fails cleanup: rerun stim stop when it answers. Missing or unapproved local
credentials require stim doctor to restore access before retrying stop. An
unreadable machine or session remains recorded; status warns and stop names the
workspace-state key to inspect. Only that slot's ios run refuses; restore its
recorded machine and session from the host, then run stim stop for that slot.
Reload returns a JSON error with that remedy when no other app can reload;
logs remain readable. Unknown selection or agent metadata is normalized
without discarding the owner. idle.minutes
does not stop a hosted simulator in this phase; its recorded session keeps Metro
from idle stopping. Reruns upload only missing manifest and file digests from a
session-scoped store; the host verifies bytes before reuse. When the iOS build
ran on the hosting Mac's pinned node, it takes matching files from that build.
A refused or timed-out handoff falls back to upload, retrying a still-busy host
for at most one minute.

HOSTED PARKING

The host reads pool.iosParkedMax and pool.androidParkedMax from its own home,
with STIM_POOL_IOS_PARKED_MAX and STIM_POOL_ANDROID_PARKED_MAX overrides.
Each platform has a separate hosted limit across all clients; 0 disables parking.
With STIM_HOME set, parking requires the explicit platform environment override.
Only healthy devices of still-approved clients are parked. The journal reports
stopped to clients, and the device stays ledger-owned in its session's private
home, outside the host's local parked pool. Parked devices persist across a clean
stim-server restart.

A new reserve adopts the oldest compatible parked device of the same client.
iOS matches resolved device type, runtime and architecture; Android matches
system image, device profile and architecture. Adoption clears app data by
removing every third-party app; iOS also resets privacy and keychain. Parking and
adoption remove session app copies but keep the content-addressed upload store,
so the first run after adoption uploads only changed files. Devices are never reused across clients.
The oldest parked devices beyond the host's platform limit are deleted through
owned-device teardown, also after a limit decrease. Adoption-time reconciliation
retires missing, renamed, running or unowned candidates; failed retirement keeps
the record. Revocation retires that client's parked devices.
On the hosting Mac, \`stim gc --dry-run\` lists parked hosted devices and
\`stim gc\` deletes them through their session homes under a session
claim. Held claims and unverified ownership keep the device. Android deletion
requires visibility from this shell's Android environment; otherwise run gc with
the server's ANDROID_AVD_HOME/HOME. Records no longer listed in their session
ledger are already removed and skipped. Reconciliation
clears its parked marker after the session ledger becomes empty.

stim logs and stim logs --errors pull native device records from bounded host
queries. Concurrent followers share a collection, throttled per session, without
blocking app delivery, viewing or control. Stop limits each log drain to 30 seconds with
progress on stderr and a no-progress guard. The host collects a bounded final
tail before parking or deletion, including on revocation or server close; stop copies it
back afterwards. If the final collection drops a backlog interval and eventually
succeeds, a device warning record names that interval. A damaged collection checkpoint is ignored and
rebuilt; it never blocks reading collected records. The client waits up to
280 seconds for stop. The final collection, parking, the stop that follows a failed
park and worker termination paths fit within
that wait; an in-flight handoff copy and closing Metro or view transports are
outside those worker bounds.
Collected records remain in the session home after parking or deletion, for the
client to copy, until the host removes the home an hour after the session stopped
(a parked session's home stays while it lists the device); app blobs and
materialized bundles are removed at stop. Native queries read persisted
entries, overlap by five seconds and de-duplicate; info-level or later-persisted
entries may be unavailable. JavaScript logs arrive through Metro.

AGENT CONTROL

On the hosting Mac, set hosting.agentDriver to auto, agent-device, or argent.
Commands mirror directly over stim-server's authenticated device-host RPC
connection (device-host.agent.exec), working identically over Tailscale and
local: LAN with no remote-config file, bearer token, or local driver binary
required on the client:

  stim agent-device open <bundleId>
  stim agent-device snapshot
  stim agent-device click <ref>
  stim agent-device screenshot ./shot.png
  stim argent describe

Status prints agent: <command>; ios.host.agent in --json carries driver, drivers
and command. On every call, the host re-verifies session ownership and the exact
ledger-owned simulator UDID, runs the driver in a session-private state directory
pinned to that UDID (policy.json for agent-device; ARGENT_SIMULATOR_WATCH_UDIDS
and ARGENT_ALLOWED_DEVICES for argent), and kills active child processes on
disconnect, stop, or revocation.

${HOSTED_COMMANDS('simulator')}

${HOSTED_RECORDING('simulator')}

If hosting.agentDriver is none or no permitted driver is installed on the host,
agent reports { driver: 'none', setting: 'hosting.agentDriver' }. No other
simulator becomes reachable.

Stim Desktop and the phone app view and control the simulator through this
machine's stim-server relay, with an "on <machine>" label. Turn on Allow connections
in Desktop; pair the phone with this machine, not the hosting Mac. frames.subscribe
and control.begin address workspace, platform ios and slot, including named
slots. The relay shares one authenticated host connection with hosted macOS
viewers. Stopped sessions show a rerun remedy; unavailable hosts report why
frames cannot arrive. Replay, duoFrame and physical targets are refused for
hosted subscriptions. Desktop hides local Simulator.app, rotation, hardware
buttons and simulator options; touch and text use the relay. The phone can also
send the host's supported button, rotation and posture inputs.`,
    },
    eas: {
      summary: 'download a matching EAS development build; explicit profile, costs, cache and miss remedies',
      body: () => `EAS DEVELOPMENT BUILDS

  stim ios --eas-profile ios-simulator
  stim android --eas-profile development
  stim ios --eas-profile development-device --device <udid>
  stim android --eas-profile development --device <serial>

An eas.json file does not select EAS automatically. The flag names the profile
and selects EAS Build as the artifact source. The profile must resolve to
"developmentClient": true and "distribution": "internal". For iOS, set
"ios.simulator": true for a simulator, or false (or omit it) for --device.
An explicit ios.buildConfiguration must be Debug;
android.gradleCommand must be a single :app:assemble<Variant>Debug task producing
an APK. Install eas-cli and authenticate with eas login
or EXPO_TOKEN. The Expo app must already be linked to the intended EAS project.

Use the profile the user names. Otherwise inspect eas.json, including extends
and platform overrides, for the requested platform, simulator or physical
device, and app variant or environment. Choose a profile only when those
requirements identify one compatible development profile. If there is no
compatible profile or the choice is ambiguous, ask the user. Profile names
alone do not establish compatibility. Confirm the resolved settings with
npx eas-cli config --platform <ios|android> --profile <name> --json --non-interactive.
Pass the selected name to --eas-profile; the CLI does not infer it.

Stim delegates profile inheritance, environment resolution and fingerprinting
to EAS CLI. fingerprint:generate uploads fingerprint metadata to EAS. It does
not start a native build. EAS access is needed even when the artifact is
already cached, because the current profile and fingerprint must be resolved.

Stim matches the EAS project, profile, native fingerprint, platform and
simulator/internal distribution target against a completed build. It downloads
an iOS .app or Android .apk with EAS CLI, then uses its existing installation,
Metro connection, log capture and launch verification on the selected device.
The flag also works with --remote; remote EAS Simulator sessions have their
own costs, independent of this download path. Local --scheme, --configuration,
--variant and --no-build-cache selectors
cannot be combined with --eas-profile. Local configuration/variant defaults
are ignored for this development-build run.

Physical devices use Stim's usual selection and lease rules. An iOS app must
have a development-client URL scheme and a valid embedded provisioning profile
that includes the target UDID. Stim installs the signed app without re-signing
it. If the profile does not admit the device, the remedy points to
npx eas-cli device:create and npx eas-cli build --platform ios --profile <name>.
Registration, signing changes and cloud builds need session authorization.
Run the EAS build interactively when its provisioning profile needs refreshing,
then retry the same Stim command.

Start Metro with stim start as usual. Metro uses the local workspace's
environment; arrange the appropriate local variables before starting it.
EAS environment resolution for native fingerprinting does not configure Metro.

EAS CLI caches extracted artifacts by project and build ID in its own temporary
cache. Stim calls build:download and uses the returned artifact without making
another cache copy. Every run queries the latest matching build, so a rebuild
with a refreshed provisioning profile is selected even if its native fingerprint
is unchanged. Stim coordinates concurrent downloads by project and build ID.
cacheHit: "remote" identifies the EAS source, including when EAS CLI reuses its
disk cache. The fingerprint fact is the EAS native fingerprint. Stim's local
buildCache and remoteBuildCache settings do not control EAS CLI's cache.
EAS cache files are managed by EAS CLI and are outside Stim gc.

On STIM_EAS_BUILD_MISSING, Stim stops before acquiring a device and prints:

  npx eas-cli build --platform ios --profile ios-simulator

Run that command only when the session authorizes the potentially billable
cloud build. Once it completes, retry the same Stim command. With
--eas-profile Stim never starts a cloud build or falls back to local
compilation. Authentication, network, invalid output or download
failures produce STIM_EAS_UNAVAILABLE, with the failed EAS command to inspect.
An eas-cli older than 18.9.0 cannot run build:download --build-id; Stim reads
eas --version first and refuses with STIM_EAS_UNAVAILABLE and the upgrade
command before any EAS lookup. stim doctor reports it in a project with eas.json.
If another run holds the artifact claim, wait for it to finish and retry.

EAS BUILD FALLBACK: remote.easBuildFallback names a profile (guide settings
eas). A run without --eas-profile that misses every cache, finds no free build
slot here and no remote machine that takes the build prints

  build       no free build slot here (concurrency.maxBuilds 1); <why no
              remote machine> -> building on EAS Build with profile <name>
              (remote.easBuildFallback)

then runs the lookup above. A finished build of the fingerprint installs as
cacheHit "remote". Otherwise Stim runs eas build --no-wait (billed), polls
build:view and downloads the result; builtOn and offloadedTo are "eas" and
offloadReason names the reason and the EAS build. An interrupt or SIGTERM
cancels that build; one a crashed run left is cancelled by the next fallback
run of the same EAS project. A profile with autoIncrement, or an expo-updates project
whose native project Git does not ignore or that has a .easignore, never starts one. Nothing is stored in Stim's build cache. If EAS cannot build it,
one line says why and the run waits for a local slot.`,
    },

    readiness: {
      summary: 'implement recommended pending/ready app logs, deadlines, errors, and platform isolation',
      body: () => `RECOMMENDED APP READINESS

No package or SDK is needed. This applies to debug ios/android launches with
Metro verification enabled, not release builds or --no-metro-check.

1. Add this at app startup, before essential initialization:

     if (__DEV__) console.info('[stim:readiness] pending');

2. Use the app's real ready state: essential initialization succeeded, usable
   content rendered, and the splash screen hidden. From that success path:

     if (__DEV__) console.info('[stim:readiness] ready');

   In an Expo root component with an existing isReady state:

     useEffect(() => {
       if (!isReady) return;
       let active = true;
       SplashScreen.hideAsync().then(() => {
         if (active && __DEV__) console.info('[stim:readiness] ready');
       }).catch(console.error);
       return () => { active = false; };
     }, [isReady]);

   Import useEffect from react and SplashScreen as a namespace from
   expo-splash-screen. Keep the pending log outside the component at module
   scope, before startup work. Use the project's existing splash lifecycle;
   do not add a splash dependency to a bare app just for this integration.
   Static imports run before module-scope statements. If imported startup work
   must opt into the wait, emit pending from an earlier app entry module before
   loading that work. A failure before pending keeps the default check.
   Cover login, onboarding, and deep links. Do not report ready merely on
   root mount, on a timer, in a failure handler, or in finally.

3. Run the platform command from the app directory. Check for the readiness
   phase and inspect the UI on the reported device. Exercise a slow success,
   a missing ready message, and a startup error. Retain the relevant output.

Without an observed pending, Stim keeps a 3-second stability window. It
starts when the app's React Native runtime logs \`Running "<name>"\` for this
launch on either platform, or at bundle delivery when no such line arrives.
A fatal record or an exited process inside the window fails the launch, and
an app error inside it, such as a first render that throws, is reported with
the launch.
Managed Metro servers report the native bundle response
finishing; build-complete output alone does not close an observed request.
Without response capture, Stim falls back to the build-complete marker.
When Android reports queued JavaScript loading, Stim waits for a device
JavaScript log before starting stability, bounded by the bundle timeout.
Pending must be observed before the stability window closes, so log it
before the root component renders. It opts into
waiting for ready until 30 seconds after bundle delivery, or after the
Android JavaScript log when Stim waited for one.
Repeated pending messages never extend the deadline. Ready can end the wait
early; an app error or process exit interrupts it. No ready means readiness
not confirmed, not a crash or successful readiness.

Only exact standalone info/debug messages captured from this app's device log
for this platform and current launch are accepted. Stale, other-platform,
error-level, and embedded example messages are ignored. Unlabelled shared
Metro output cannot identify a platform. If pending is not captured in time,
including when device logs are unavailable, the default check applies. On a
device hosted on another Mac (--remote <machine>), the device log is the copy
pulled from that Mac during the launch check, and each window waits up to 10
seconds for the copy to cover it.

The app declares readiness; Stim does not inspect a rendered frame. This does
not change launched JSON semantics or the need to inspect the expected UI. A
reload request does not run this launch check.`,
    },
    verification: {
      summary: 'reproduce the affected behavior, verify the change on the reported device, and retain proof',
      body: () => `VERIFY THE CHANGE

For a UI change or bug fix, decide what observable result would prove the task
is complete. A successful build, a live process, or an empty log query does
not prove that result.

1. On the device reported by ios or android, reproduce the affected behavior
   before editing. If the issue does not reproduce, record what you tried
   instead of claiming it did.
2. Make the change. JavaScript and TypeScript normally use Fast Refresh;
   native input changes need another ios or android run. Follow the printed
   recovery remedy if an error screen remains or the native process exited.
3. Use the full reported device ID with your UI automation tool. Continue in
   the existing session for that device when one exists. Wait for the expected
   content or control before inspecting the screen; launch evidence alone
   does not prove that the first screen has rendered. Bound the wait and report
   verification as incomplete if the expected state never appears.
4. Repeat the affected interaction and check its expected outcome. When it
   is wrong, read stim logs --errors: the records, not just the exit code.
   Earlier client errors can remain after Fast Refresh; compare their
   timestamps with the reproduction and check whether they recur. Do not
   relaunch just to clear the log window. An empty query does not prove log
   capture succeeded.
5. Retain a screenshot for a visible result or a short recording for an
   interaction. Report what you exercised, what you observed, any unresolved
   errors, and the proof location before stopping the app or removing the
   worktree. If device access or another prerequisite prevents verification,
   name the missing check.

For a change without a UI effect, use the relevant runtime output or test
result as proof instead of requiring an unrelated screenshot.`,
    },
    progress: {
      summary: 'phase lines, the label set, heartbeats and their ~ estimate, what warm, start, stop and remove print',
      body: () => `PROGRESS ON A LONG RUN
  Native build progress goes to stderr. In \`--json\` mode, stdout carries only
  the result payload. Plain \`start\` also prints progress on stdout. Every
  progress line has the same shape -- two spaces, a label padded to eleven
  columns, the FACT, and the time the step cost:

    <label>     <fact> (<duration>)

  The labels are a closed set, and nothing else is ever printed in that
  column:

    agent-device
    branch      budget      build       cache       caches      carry
    checkout    daemons     deps        device
    devices     error       failed      findings    fingerprint gems
    install     installs    ip.txt      lan         launch      lease
    lock        log
    logs        meaning     metro       pods        port        prebuild
    project     readiness   ready       remedy      removed     resolved
    result
    services
    setting     settings    setup       state       stats       stop
    storage     swap        verify      version     workspace   worktrees

  \`app\` and \`compilation cache\` join them in the stdout block a successful
  run ends with. When a native build runs, its compilation-cache result is
  printed once as a \`cache\` progress line as soon as the build returns,
  including a failed build. It survives a later install or launch failure.
  The stdout \`compilation cache\` line is only for an artifact-cache hit
  (compilation did not run). A line states a fact; the reason a fact matters
  lives in this guide, not in the run output. Both platforms use the
  same words, so \`build       ok (51.8s)\` and
  \`launch      com.example.app (2s)\` read the same on iOS and Android; the
  artifact name is in the \`--json\` payload.

  A step that costs real time is named and timed, including the step that
  creates or reconciles the owned device:

    device      stim-app-412 (BF2A..) created (2m14s)

  On iOS that step does not wait the boot out. A run that creates its
  simulator and has to wait to boot (a full device cap, a boot slot or memory)
  builds for any simulator meanwhile, and the line's time runs from the start
  of the step to the creation, inside the slot. A run that does not wait
  creates the simulator, asks it to boot, and hands the wait back,
  so the run fingerprints the native inputs and resolves the build cache
  while \`simctl bootstatus\` is still running; it joins the boot before it
  installs anything. The \`device ... booted\` and \`fingerprint ...\` lines
  each report their own elapsed time, and those two overlap -- adding every
  line up overstates the run.

  A step that is still running heartbeats every 30 seconds, on the 30-second
  grid, so the values read 30s, 1m00s, 1m30s and never repeat. A heartbeat
  reuses its phase's label and column and names what the phase is doing, never
  the build tool's own last line -- that transcript is in the build log
  (\`logs --source build\`):

    build       still compiling (1m00s of ~3m10s)
    build       still compiling (4m00s, usually ~3m10s)
    build       still compiling (1m00s)
    pods        still installing (1m30s of ~1m40s)
    build       waiting on /w/app-411 (pid 41233, 1m30s elapsed) -- stim guide lifecycle concurrency

  The \`~\` value is an estimate, never a countdown; the third line is a
  project with no record to estimate from yet. \`guide facts stats\` says where
  the number comes from. A build on another machine ends its heartbeat with
  \`(on <machine>)\`, and once that machine has relayed no build output for 5
  minutes the heartbeat also says so and quotes the last line it relayed:

    build       still compiling (7m00s); no build output for 6m00s, last line: "Build complete! (93.69 secs.)" (on mini)

  The lifecycle commands use the same column. \`worktree warm\` reports
  copied and kept entries on stderr, with empty stdout:

    carry       copied node_modules from /w/main
    carry       complete: 1 ignored entries copied, 0 kept, 0 failed

  \`--refresh\` always prints a \`lock\` line, then its own facts, one per
  step, before those. A plain warm prints the \`lock\` line only when its copy
  actually waited for another warm. A current refresh reports
  \`lock        acquired shared (seed current)\`; a refresh needing changes
  reports \`acquired exclusive\` with the reason from its initial check:

    lock        acquired exclusive (fast-forward 2 commits) (waited 12s for stim worktree warm --refresh pid 41233) -- stim guide lifecycle worktrees
    checkout    janic/wip 2 commits behind origin/janic/wip -> fast-forwarded to 4b81e0c
                not the default branch (main); worktrees seeded from this copy
                carry janic/wip's dependencies
    deps        source /w/main: pnpm-lock.yaml unchanged -> skipped
    pods        source /w/main/apps/mobile: ios/Podfile.lock changed -> pod install (1m12s)

  A wait reports how long this caller has waited and names the holder:
  \`lock        waiting 40s for stim worktree warm --refresh (pid 41233) -- stim guide lifecycle worktrees\`.

  \`start\` names the port and the dev server mode on one line
  (\`metro       starting on port 8083 (expo-child, supervisor pid 34856)\`),
  and \`stop\` reports what it released:

    stop        supervisor pid 34856
    stop        collector ios pid 45268
    device      shut down stim-e2e-2
    port        released 8084

  \`stop\` verifies the outcome instead of trusting that the shutdown command
  ran: for a simulator it waits for the Shutdown state the same way park does
  (\`guide lifecycle pool\`), and for an emulator it waits for the AVD's
  process lock to clear. A device that never gets there is reported as
  FAILED, not shut down, and the run's exit code reflects it; \`--json\`
  carries the same outcome in \`device.<platform>.status\` ("failed") plus a
  \`remedy\` field naming the manual command and \`stim gc\` as the
  fallback:

    device      failed to shut down stim-e2e-2: simulator 9C1F.. is still
                Booted after 2 shutdown attempts and 30s of waiting
                check it with \`xcrun simctl list devices\`, then \`xcrun
                simctl shutdown 9C1F..\` yourself -- if it will not respond,
                \`stim gc\` reclaims it

  \`stop\` still never deletes the device itself, even on this failure path.

  \`worktree remove\` reports itself the same way: the branch decision, the
  owned device, any released device lease, and this workspace's own state
  directory, each on its own line. Nothing prints on stdout; even the removed
  path is on stderr:

    branch      kept app/412 (Stim did not create it)
    device      parked stim-parked (iPhone 17 26.5) 9c1f (9C1F..)
    lease       released the ios lease on 00008101-000A10913C89001E (it ran until 14:32:10)
    workspace   removed /w/.stim/workspaces/3f9c2a
    removed     /w/app-412

  Removal works with any linked worktree, whether warmed or not, and does not
  require a Stim registry entry. Git-created branches are kept. An existing
  Stim ownership record permits deleting a branch only when it has no unique
  commits; otherwise the command reports why it kept it. On the source checkout,
  \`worktree remove\` reclaims only the
  environment -- the same \`device\`, \`lease\` and \`workspace\` lines, ending
  with a sentence instead of a \`removed\` line, because the checkout itself
  is never touched: \`Reclaimed the environment; the working tree stays (it
  is the source checkout).\` In a linked worktree, run from a subfolder such as
  apps/mobile, it likewise reclaims only the project at or above that folder and
  leaves the tree; run it from the worktree root, or pass the root, to remove
  the worktree.

  A worktree deleted outside Stim stays registered. Pass its path to
  \`worktree remove\`: when the folder is gone from a mounted volume, the
  command drops the record of that path and of the projects registered under
  it, with the same \`device\`, \`lease\` and \`workspace\` lines, ending with
  \`Reclaimed the environment of the deleted folder (its folder is already
  gone).\` A path on a volume that is not mounted, or one that cannot be
  resolved, is kept and refused with the reason, since the folder may come
  back. A missing path with no registered project says \`No such worktree\`.
  \`stim status\` reports such a workspace as pathMissing.

  \`gc\` names each slow step on stderr as it starts, in every mode; its
  report stays on stdout, and with \`--json\` stdout carries only the payload:

    caches      measuring 18 shared caches
    devices     listing simulators and emulators
    worktrees   checking 26 projects for merged or idle worktrees
    daemons     watchman pid 49040: checking 12 roots
    daemons     removing stale watchman root /w/app-409
    daemons     waiting up to 10s for 1 Gradle daemon to exit: pid 51234

  A GAP BETWEEN HEARTBEATS IS NOT A HANG. Stim runs device tools
  synchronously, so a long \`simctl\`, \`adb\` or copy call holds the timer
  until it returns; the next heartbeat then lands on the grid, which is why an
  elapsed value can jump. Read the phase lines, not the wall clock, before
  killing a run.`,
    },
    pool: {
      summary:
        'parked and adopted simulators and emulators: what park and adoption clear or keep, the model and runtime match, emulator storage',
      body: () => `  THE SIMULATOR POOL
  \`worktree remove\` PARKS this workspace's owned simulator instead of
  deleting it, and the next workspace that wants the same model and runtime
  ADOPTS it. Adoption reuses the simulator and the app installed on it, but
  not the previous workspace's state:

    at park       shut down and renamed
                  \`stim-parked (<model> <runtime>) <4 hex>\`; nothing is
                  erased, and the pool record names the installed app's
                  bundle id and build cache key. A simulator that is booted
                  when \`worktree remove\` parks it is kept booted, see
                  KEEPING A PARKED SIMULATOR BOOTED
    at adoption   renamed for the adopting workspace, then, inside the boot
                  the run pays anyway, \`simctl privacy reset all\` and
                  \`simctl keychain reset\`; at install, every other user app
                  except XCUITest runners (*.xctrunner) is uninstalled, and this workspace's app, when it is
                  installed, has its preferences domain deleted (an
                  expo-dev-client app's is replaced by the two dev-menu-off
                  keys, see \`guide facts devmenu\`) and its data
                  container's Documents, Library, tmp and SystemData emptied

  Adoption always clears the app's data, whichever workspace parked the
  simulator: a new workspace starts from a fresh app state. The app itself
  stays installed, so the usual byte comparison decides the install: the same
  build prints \`install     unchanged\` and skips the copy. A parked record's
  cache key that differs from this run's skips that comparison. App-group
  containers, the pasteboard, photos, Safari data and Simulator settings are
  not cleared; delete the parked simulator (gc at high or critical) when a
  clean system image is needed.
  Every install \`stim ios\` makes on a local owned iOS simulator, an adopted one included, also allows
  "Paste from Other Apps" for the installed bundle id alone, so a Command-V from
  Desktop, the phone app or a share lands in that app without an "Allow Paste"
  prompt. Stim writes that app's \`kTCCServicePasteboard\` row (Allow) in the
  simulator's own TCC.db after the install and before the launch, once it has
  checked the simulator is still Stim-owned. No setting turns it off. \`stim ios\` prints a warning for a failure and the install stands. Other apps on the simulator, Safari
  included, keep iOS's own prompt.

  A parked simulator keeps its apps and data, so it can hold gigabytes. It
  uses the Mac's disk, not a fixed partition, so there is no free-space check
  on iOS; \`stim gc --dry-run\` lists each parked simulator's app and size.

  Park takes only a simulator that reports Shutdown, or a booted one kept booted as above. It waits up to 15s for
  the shutdown to settle, retries the shutdown once, and waits up to 15s more.
  A simulator that is still booted after that is deleted instead, and
  \`worktree remove\` prints
  \`could not park <name>: ... -- deleted it instead\`.

  KEEPING A PARKED SIMULATOR BOOTED
  \`pool.bootedGraceMinutes\` (default 15; 0 shuts down at park) keeps a
  simulator that is booted when \`worktree remove\` parks it booted for that
  long, so the next adoption of the same model and runtime skips the boot. The
  pool record carries \`bootedUntil\`. Stim keeps it booted only while macOS
  memory pressure reads normal and a device slot besides this simulator is
  free under \`concurrency.maxDevices\` and \`concurrency.maxIosDevices\`;
  otherwise it shuts the simulator down as before. It also shuts it down
  unless \`daemon.mode\` is \`on\` on a platform with a daemon, because only
  the stim-daemon ends the grace period. The leftover app is
  terminated at park. \`stim stop\` applies the same gates to the workspace's
  own simulator (STOP AND THE GRACE PERIOD), so \`stop\` then \`worktree
  remove\` keeps it booted too.
  Adopting a booted parked simulator runs the same cleanup as any adoption
  (privacy and keychain reset, other user apps removed, app data cleared, the
  install verified by bytes) without the boot, and prefers it over a shut-down
  one. The stim-daemon shuts a booted parked simulator down, through
  teardown, when its grace period passes, under any macOS memory pressure
  (before it touches a workspace's device), and before it reclaims another
  workspace's device for a run waiting on a device slot; the simulator stays
  parked. Booted parked simulators count against the device caps. \`stim
  status\` shows how many are booted. Android emulators are shut down at park.

  STOP AND THE GRACE PERIOD
  While the same gates hold (\`pool.bootedGraceMinutes\` above 0, macOS memory
  pressure normal, a device slot free, \`daemon.mode\` \`on\` on a platform with
  a daemon), \`stim stop\` leaves the workspace's owned iOS simulator booted
  instead of shutting it down. It still stops Metro, the collectors and the
  app, and ends agent-device sessions on the simulator. The simulator stays
  assigned to the workspace; \`stop\` records a deferred shutdown with its
  expiry in the workspace state and makes sure the stim-daemon runs. \`stop\`
  prints \`<name> stays booted for N minutes\`, and \`stop --json\` reports
  \`device.ios\` as { status: "kept-booted", label, until } with \`ok\` true.
  Grace also requires a reachable persistent stimd in acting mode; an attached
  stimd cannot enforce it after its command exits. If any gate fails, \`stop\`
  shuts the simulator down as before.
    - \`ios\` in the workspace before the expiry uses the booted simulator, with
      no boot, and forgets the record.
    - \`worktree remove\` parks it booted under the park gates, or shuts it
      down.
    - The stim-daemon shuts it down, through teardown under the workspace's
      native-run lock, when the expiry passes or macOS memory pressure is not
      normal. A workspace whose dev server runs again only loses the record.
    - To shut it down now run \`STIM_POOL_BOOTED_GRACE_MINUTES=0 stim stop\`;
      the setting at 0 turns the deferral off. There is no \`stop\` flag.
  Until the expiry the idle stage leaves the stopped workspace alone, and
  \`gc\` does not count the simulator as a reason to keep its worktree.
  A repeated \`stop\` keeps the first expiry. Android emulators are shut down
  by \`stop\`; \`stop --slot\` shuts the slot's simulator down at once, because
  the dev server it leaves running ends the deferral; and the daemon's idle stop
  and automatic maintenance never defer.

  Adoption matches the device type AND the runtime EXACTLY: a ticket that asks
  for an iPad never gets an iPhone, and a request for iOS 18.5 never gets 26.5.
  No match creates a new simulator, as before. After a runtime upgrade the
  parked simulators on the old runtime are never adopted; they leave by
  eviction or \`gc\`.

  The pool targets at most \`pool.iosParkedMax\` simulators (default 3). Past that the oldest parked one is deleted:

    device      parked stim-parked (iPhone 17 26.5) 9c1f (9C1F..)
    device      deleted stim-parked (iPhone 17 26.5) 4b02 (pool over 3)

  A failed or unverifiable deletion keeps its ownership record so \`gc\` can
  retry it. The reported pool can temporarily exceed the bound rather than
  orphaning a simulator.

  Adoption and deletion share a process-identity claim for each parked iOS
  simulator or Android emulator under $STIM_HOME/pool-locks. A live owner
  excludes both operations. A proven dead or different owner is recovered on
  the next attempt, unless it may have left native work running. Deletion also
  puts an opaque marker on the pool record so older Stim versions keep it
  protected. New versions resolve that marker through the same identity claim.
  When a marker outlives its owner, Stim cannot tell whether the erase or
  deletion ran, so adoption treats the device as erased and drops the recorded
  app, cache key and scheme approvals. An erase
  that fails after the erase command started keeps the device parked without
  them for the same reason.
  A crash during a synchronous device-tool call leaves that work unverifiable; inspect
  the old process and its native children before following the claim's removal
  remedy. See \`stim guide errors STIM_CLAIM_REFUSED\`.

  Older inline \`deletionClaim\` markers contain only a pid and stay protected,
  even when that pid is absent. After verifying that neither the old Stim
  process nor its native child is using the device, remove only that parked
  record's \`deletionClaim\` field from config.json, then retry. Keep the pool
  record and device; do not remove the whole config.

  and an adopting run says so where a plain boot would say \`booted\`:

    device      stim-app-412 (iPhone 17 26.5) (9C1F..) adopted (17s)

  That time includes the two resets, so it runs longer than a plain boot.
  \`stim status\` prints one line while the pool is not empty:

    pool: 2 parked iOS simulators (max 3)

  \`stim gc --dry-run\` reports the pool, and \`stim gc\` at high deletes the
  oldest entries it can re-verify until the level clears, and at critical
  all of them:

    Parked simulators (2, 4.1G):
      ios stim-parked (iPhone 17 26.5) 9c1f (9C1F..) iPhone 17 26.5 parked 3d ago com.example.app 2.3G
                  gc attempts verified deletions and keeps failures.

  No CLI path erases a parked device and keeps it parked.

  Automatic maintenance's daily age sweep deletes the devices
  parked for maintenance.olderThanDays (3; 0 never).

  If simulator listing or deletion fails, \`gc\` reports the failure
  and keeps that entry. It never turns an unverified absence into a dropped
  ownership record.

  That deletion works even under a redirected \`STIM_HOME\`, where the sweep
  for unlisted \`stim-\` devices stays refused: a parked record in THIS config
  proves that simulator is Stim's and parked by this home. \`stop\` never
  parks -- it shuts the owned simulator down and keeps it assigned. Neither
  does \`gc\`, which is deleting what it finds.

  ANDROID EMULATOR POOL
  Android uses the same bounded park/adopt lifecycle, with
  \`pool.androidParkedMax\` (default 3) or STIM_POOL_ANDROID_PARKED_MAX.
  A redirected STIM_HOME disables parking unless that environment override
  is set. Zero disables parking and adoption. \`stop\` keeps the assignment;
  \`worktree remove\` parks eligible AVDs, and \`gc\` deletes parked ones at
  high (until the level clears) or critical (all).

  Adoption matches the system image, data partition size, and the creation
  settings from android.avdConfig / android.avdConfigFile. The AVD keeps its
  original stim-<label> name. Parking keeps its user data and Quick Boot
  snapshot, so the installed app stays and the pool record names its package
  and build cache key.
  Incompatible AVDs stay parked until eviction or GC. AVDs created by older
  versions without a recorded creation configuration are deleted at removal.

  When a fresh AVD's preferred name belongs to another workspace or a parked
  entry, Stim adds a short suffix instead of taking over that device. Always
  use the actual device name and serial reported by the platform command.
  Creation reserves the owned AVD before running native tools, so other
  workspaces can update config while GC and teardown retain that reservation.
  Interrupted creation keeps an incomplete record and protects its recorded
  native process group until it exits. Retry \`stim android\` for owned-device
  cleanup and recreation; a live or unresolved per-AVD claim
  refuses cleanup. Follow \`stim guide errors STIM_CLAIM_REFUSED\` before
  manually clearing a claim, and keep the AVD data while its process state
  cannot be verified.

  Android cleanup happens AFTER boot, before install or launch:
  \`adb shell pm clear\` clears the adopting app's data while retaining its
  APK, and other third-party apps are uninstalled. If ADB goes offline or closes the
  connection, Stim waits for boot readiness and retries cleanup for up to 30
  seconds, verifying the same owned AVD before each destructive command.
  Failed cleanup blocks launch and remains pending for a retry. The installed APK's SHA-256 must match the
  requested artifact before Stim skips installation; a package name or cache
  key alone is insufficient, including for release builds with swapped JS.
  If the retained APK has a conflicting signer or version, adoption uninstalls
  it and retries installation. Adoption stays pending until installation succeeds.

  An emulator's /data partition is fixed, so an adopted AVD can run out of
  room. Before installing, adoption reads the free space on /data
  (\`adb shell df -k /data\`) and needs twice the APK size plus 512 MB. When
  there is less, it runs \`pm trim-caches\`; when that is not enough, it
  shuts the emulator down, wipes its user data through centralized teardown,
  boots it again and installs:

    device      stim-app has 97M free on /data after removing other apps and trimming caches; wiping its user data
    device      stim-app (emulator-5556) booted with wiped user data

  An install that fails with INSTALL_FAILED_INSUFFICIENT_STORAGE gets the
  same steps: trim caches and retry, then wipe and retry. Only an adopting
  run does this; a workspace's own emulator never loses data to it.

  The wipe resets apps, accounts, device settings and the shared storage
  inside the data partition; the AVD's creation settings and any separate
  SD card image remain. Status lists parked Android emulators; GC
  reports their system image, hardware profile, age, recorded app and disk
  size.
`,
    },
    builds: {
      summary:
        'cache misses, .fingerprintignore, --plan, cache levels, the key, generated native dirs, install, restart',
      body: () => `WHY A BUILD MISSED THE CACHE
  The cache line of \`stim ios\` or \`stim android\` names what changed. In a
  React Native app one changed file is named, with the hint below when it
  sits under ios/ or android/; several group by top directory:

    cache       miss: ios/reports/last-run.json changed -- list it in .fingerprintignore if it is build-irrelevant
    cache       miss: ios/ changed

  Find the changed files without building:

    stim ios --plan --json       missReason.changes[].source
    stim status --json           lastBuilds.<platform>.missReason, and the last
                                 10 runs in builds.<platform>
    stim logs --source build     the fingerprint_diff record (up to 20 sources)

  A file that changes on every run without changing the native build keeps
  every run cold: a report a tool rewrites, a build stamp.
  List it in \`.fingerprintignore\` at the project root (root-anchored like
  @expo/fingerprint; use \`**/\` for nested paths) and commit it:

    # .fingerprintignore
    ios/reports/last-run.json

  .gitignore does not take a file out of the key: in a committed ios/ or
  android/, the fingerprint hashes every file outside the built-in exclusions
  below, whether Git ignores, tracks or has never seen it. Never list a real
  native input (a Podfile, a gradle file, the app config) to force a hit:
  that trades a slow build for a wrong one.

  Other miss reasons: a native dependency or config plugin changed (a real
  rebuild), "no earlier build of this project in the cache to compare with"
  (the first build), and "native inputs match the last build; no cached app
  for this configuration or target" (another scheme, configuration, variant
  or ABI). The miss line is recorded as lastBuilds.<platform>.missReason
  (\`guide facts status\`); with no baseline, it says there was nothing to
  compare with. The baseline is the entry this workspace's last build of the
  platform used, else the newest one another worktree of the project used.
  Each local entry keeps per-source hashes of its fingerprint for this diff.

WHAT .FINGERPRINTIGNORE IS FOR
  Two workspaces share an entry only when they hash alike, and a file that
  changes without changing the BUILD breaks that silently: a cache that never
  hits looks exactly like a cache that is not there.

  Stim already excludes generated build directories and local tool state from
  native tree walks, for example DerivedData, xcuserdata, .gradle, .idea,
  local.properties, .expo and .git. Registry packages count by identity rather than by walking
  node_modules. ios/main.jsbundle and ios/assets count only when Git tracks
  them. A project does not repeat these exclusions.

  Everything else is the project's call, including a lockfile whose checksums
  embed machine paths; ignoring a path any project might read turns a slow
  build into a wrong one. Not \`ios/Podfile.lock\`: its checksum of a podspec
  that names the checkout's path (the precompiled ExpoModulesCore) changes
  with the path, and the fingerprint counts the checksum of the podspec with
  the path left out, so checkouts of one commit get one key. It does so only
  for a checksum equal to the sha1 of the pod's file in ios/Pods/Local
  Podspecs, or of it with the source checkout's path in a worktree whose Pods
  warm moved, so any other change still changes the key.

  Gitignored signing files under ios/ or android/ count too, so one that
  differs per machine splits the cache key between developers and CI. List
  one here only when no build Stim caches reads it, such as a fastlane .p8 App
  Store Connect key, or an upload keystore when only Debug builds go through
  Stim. A listed file no longer changes the key, so a cached app would keep an
  old signature. Build machines still receive ignored files needed for
  config evaluation, autolinking or bundling.

  \`stim doctor\` recomputes the current fingerprint and reports inputs it
  cannot safely evaluate or offload. Its determinism and worktree parity checks
  run project config and autolinking in an isolated child, so run doctor only
  in a checkout whose project code you trust. The parity check makes a
  temporary git worktree of HEAD; before it runs, doctor removes the leftover
  ones of ended Stim processes and unregisters them in the repository they
  were created for. Untracked native files can move the key on one machine
  and not another.

PREDICTING THE NEXT BUILD (--plan)
  \`stim ios --plan\` and \`stim android --plan\` say whether the next run is a
  cache hit and how long it should take, without building, booting,
  installing, or starting Metro. They take no workspace lock and write no
  Stim state, cache entry or statistic, so they run beside a build.

    stim ios --plan
      plan        ios 1b625d.. -> local cache hit
      expect      ~2.7s (median of 1 hit run)

  A plan resolves the key with the same selection flags the run would use and
  looks in the build's order: the local cache, the cache.provider setting's
  provider, then the app config's build cache provider. A remote check
  downloads the artifact (providers have no lookup without a download): the
  cache.provider tier into a temporary directory the plan removes. On a miss
  it adds the prebuild decision the run would make and, with cache reads on,
  the miss reason the run would print; when a prebuild is pending, the
  reason's kind is prebuild-pending and compares the fingerprint before it.
  With --eas-profile it asks EAS for a matching build and downloads nothing.
  expectedMs is the median of this project's recorded runs with that outcome;
  the payload is in \`guide facts plan\`.

  A plan is a prediction: another workspace can store the key first, a
  prebuild or pod install can move the fingerprint (the run then looks up the
  new key once), and a Release hit that fails its JS swap builds fresh. An
  integration without a planner refuses --plan with STIM_BAD_ARG; so do the
  run-only flags (--device, --wait, --no-wait, --no-metro-check, and on iOS
  --install-runtime and --simulator-app), a native Xcode plan with any remote
  (plan it with --remote local), a Mac that does not answer, eas or proxy, auto
  that would use an EAS Simulator now, and, without --eas-profile, the
  experimental Android compiler CAS. With a named Mac a plan reads the
  architecture or ABI from that Mac's device offer; with auto it repeats the
  placement decision and reports it in placement, noting when a listed Mac
  would build for another architecture. An Android plan reads the ABI from
  the slot's emulator or the image a new one would use; with no image
  installed it keys on the one a run would install, and refuses with
  STIM_NO_DEVICE when android.installImages is never.

THE BUILD CACHE HAS THREE LEVELS
  1. Stim's own, on this machine: a directory under ~/.stim shared by every
     worktree, keyed on Stim's fingerprint of the native inputs. Free,
     instant, offline, and the only level a project without a provider has.
  2. The project's own cache provider, on ANY project: \`cache.provider\` in
     the settings, a module implementing the stim/plugin cache-provider
     contract (see \`guide settings\`), which also serves the Metro transform
     cache. Consulted only when level one misses; a hit is stored into level
     one before install.
  3. On an EXPO project only, EAS when the app config sets
     \`expo.buildCacheProvider\` to "eas". Consulted only when levels one and
     two miss, bounded so a slow or expired remote cannot stall the loop; a
     hit is copied into level one. An ABI-targeted Android Debug build skips
     this tier because its run-options contract cannot distinguish ABIs.
  Stim ignores custom Expo cache plugins and warns only when the project
  has no \`cache.provider\` configured.
  After a build, the result is stored locally AND handed to both providers.

  The "eas" tier needs eas-build-cache-provider in the app and an installed
  eas-cli in the app or on PATH; Stim never installs eas-cli during a lookup.
  It runs fixed EAS CLI commands without loading the provider SDK, and
  fingerprint generation uploads fingerprint metadata to EAS. Each phase has
  one deadline; a timeout or cancellation stops that phase's CLI process. A
  custom Windows batch launcher needs a project eas-cli installation so Stim
  can stop Node directly.

  Stim never configures a provider or suggests changing one; doctor does not
  ask for one either, since a provider only serves builds run OUTSIDE Stim. A
  provider that fails to load, times out or errors produces ONE note per
  failure class and the run continues on the local cache. \`gc\` trims and
  clears local caches only: the provider contract has no delete operation.

WHAT THE KEY COUNTS
  Evaluated app config and autolinking, native build scripts and their
  relevant environment, tracked native folders, patches, native files of
  linked, local, git and file dependencies, and package.json install script
  text and the scripts they call by name (not files they read; reinstall on
  edit). Registry packages count by their identity. Version fields, EAS
  configuration and Metro-bundled JavaScript are excluded.
  fingerprint.config.js extraSources applies unless cache.fingerprintInputs
  is set to an array of app-relative paths; even an empty array overrides it.
  If config code enumerates process.env (so ambient host or session vars
  enter env:*), set cache.fingerprintEnv (project allowlist) or
  cache.ignoreEnv (machine or project ignorelist) with exact names or * globs.
  The ExpoConfig flags of its sourceSkips remove config parts as
  @expo/fingerprint does (ExpoConfigExtraSection for a build time in extra).
  Other fingerprint.config.js options do not apply; stim doctor reports them.

  DOTENV FILES. A URL only JavaScript uses in .env.local can differ between
  worktrees. Stim hashes the resolved Expo app config, including extra,
  and the files and environment values config, plugins or autolinking read.
  A plugin that reads MAPS_KEY before registering a mod counts the value
  Expo loaded, even if only the mod uses it.
  In Expo and plain React Native apps, if an app or linked package build
  script mentions a dotenv file (as react-native-config does), Stim counts
  root .env and .env.* files except templates, .env.keys, .env.vault and
  .env.sentry-build-plugin. An explicit ENVFILE always selects its file.
  For a Gradle or Xcode script that constructs the name
  or delegates the read, list the file in cache.fingerprintInputs or
  extraSources. .fingerprintignore excludes a file and the dotenv values
  it supplies. The resolved config still counts.

  CALLBACK-ONLY INPUTS. Expo's getConfig does not run the callbacks a config
  plugin registers on mods (withDangerousMod, withXcodeProject and the like),
  so an environment variable or file read only inside such a callback is not
  in the key. Declare it in fingerprint.config.js extraSources (or the path in
  cache.fingerprintInputs), with a contents entry for an environment value:
    module.exports = { extraSources: [
      { type: 'file', filePath: 'certs/push.pem' },
      { type: 'contents', id: 'push-env', contents: process.env.PUSH_ENV ?? '' },
    ] };

  AN EDIT INSIDE node_modules/ IS NOT SEEN. Editing a dependency's native
  file in place leaves the key unchanged, so the next run installs the cached
  app without the edit. Make the change a patch (patch-package's patches/, or
  pnpm patch), or build it with \`--no-build-cache --remote-build local\`;
  --no-build-cache alone can place the build on another machine, which
  installs from the lockfile and builds without the edit. That fresh build is
  stored under the unchanged key and handed to any cache provider, so every
  worktree reuses it, edit included, until the dependency's version or
  patches change; undo the edit with another --no-build-cache build.

  A patch-package postinstall caches only when patch-package runs directly
  with a literal patch directory and supported error flags, alone or in a &&
  or ; chain (&& on Windows) with no directory change before it; other forms
  make the fingerprint uncertain. On Windows, use a double-quoted literal path
  without environment expansion.

  If embedded config or a dependency reads a private Stim credential, or
  project config enumerates an environment containing one, Stim declines to
  cache the build; remove that credential from the build environment to
  retry. The private workspace replay record keeps STIM_HOME and STIM_RUN_ID,
  but neither is sent to a build worker as a fingerprint input. An approved
  build worker receives the keyed environment values for install, prebuild
  and compilation, without Stim's own access and setup credentials; project
  build tools may print their environment in build logs. Inputs that cannot
  be mapped safely to the worker refuse offload. If config only probes or
  lists Git-ignored entries the worker cannot reproduce, Stim falls back
  locally; list needed files or directories in cache.fingerprintInputs. If
  worker cleanup cannot be confirmed, Stim retains the repository claim and
  any build-slot and selected-engine claims: verify the worker and evaluator
  groups stopped, then recover only the claim paths printed in the refusal.

  On the first build after a fingerprint schema change, older entries miss.
  A generated Expo native directory with a prebuild record from an earlier
  Stim (including Stim 1.40's) is regenerated once and recorded: with
  --clean when Git ignores it (Pods kept, hand edits lost), in place
  otherwise. A record this Stim cannot read, written by a newer Stim or
  damaged, refuses with STIM_PREBUILD_FAILED: preserve any changes, move the
  directory aside to a name that does not exist yet (for example mv ios
  ios-2026-11-12) and retry. Builds in one Stim home share the workspace
  native-run lock; separate Stim homes do not.

  A KNOWN TREE REUSES VALIDATED OBSERVATIONS. A private $STIM_HOME/fingerprint
  index keeps the inputs, environment and evaluator reads behind a key; a run
  reuses a part only while its recorded inputs still match, and checks an
  index hit in the background (a disagreement drops the record and warns; a
  check still running three seconds after run end is cancelled). With
  daemon.mode on, active workspaces are precomputed in low-priority children
  when HEAD, the lockfile or the install stamp changes. \`--plan\` reuses
  matching parts without updating the index or scheduling verification.
  Doctor and post-prebuild checks compute without the index. Project-created
  detached sessions require project-managed cleanup.

THE KEY CAN MOVE MID-RUN
  \`expo prebuild\` and \`pod install\` rewrite fingerprinted files, so the run
  fingerprints again afterwards:

    fingerprint dcbd8d.. -> 6564e2.. (after prebuild, pod install)
    cache       hit 6564e2.. (post-prebuild/pod install key)

  The artifact, the \`lastBuild\` record and any remote upload are stored under
  the SECOND hash, the one the next run computes. The second line appears only
  on a cold tree whose moved key another workspace had already stored; it
  installs that entry instead of compiling. Both platforms fingerprint once
  more after the compile: a change the build makes under node_modules/ or the
  native directory moves the key the same way (\`(after Gradle)\`,
  \`(after xcodebuild)\`). Any other input that changed while the build ran
  (the app config or a config plugin after the first lookup, or another
  source during the compile) means the artifact may not match the key, so
  Stim installs what it built and stores nothing:

    fingerprint expoConfig changed while the build ran, so the artifact may not match its key; the build will be installed but not cached

  The one exempted config change is the ios.bundleIdentifier or
  android.package that \`expo prebuild\` adds to a static app.json lacking
  one. Stim also stores nothing when a later fingerprint cannot be computed.
  In every skipped case nothing goes to the local cache, a provider or a
  remote upload, and fingerprint and cacheKey are null in the result and
  lastBuild (unavailable cache information, not an install failure). After a
  config edit, the prebuild record never takes the edited hash, so the next
  run regenerates a CNG directory from the edited config.

A GENERATED (CNG) ios/ OR android/ IS NOT IN THE KEY
  Stim hashes the app config instead, so the directory must come from that
  config, and it records the fingerprint each of its prebuilds produced. On a
  miss, an existing gitignored CNG directory whose record is not current (its
  inputs changed, it has no Stim record, its last prebuild did not finish, or
  an earlier Stim or another path wrote it) is regenerated with \`expo prebuild --clean\` before pods and the
  compile, so config plugins never run over their own output. ios/Pods,
  ios/Podfile.lock and android/local.properties are kept, so \`pod install\`
  only reinstalls changed pods:

    prebuild    ios/ not generated from this fingerprint -> regenerated clean (9s)
    pods        prebuild updated ios/ -> installed with \`pod install\` (14s)

  Hand edits under a gitignored ios/ or android/ are lost on each
  regeneration; put them in the app config (such as ios.appleTeamId) or a
  config plugin. An untracked directory Git does not report as ignored (no
  Git repository, or an \`ios/*\` ignore rule) is updated in place instead,
  with \`expo prebuild --no-clean\` (plain \`expo prebuild\` before Expo SDK
  57), which keeps what earlier config wrote: delete it before the next
  build after removing a config plugin, upgrading the Expo SDK or React
  Native, renaming the app (expo.name), or when a config plugin fails or
  duplicates its edit when run twice, and pass --no-build-cache if you
  already built after that change. A STIM_PREBUILD_FAILED over an existing
  directory names this remedy. An offloaded build regenerates the other
  machine's copy with --clean and a full \`pod install\`. A committed native
  directory is hashed and never regenerated. After a manual \`expo
  prebuild\` with a different config, delete the directory so the next build
  generates it.

IOS SCHEME SELECTION
  \`stim ios --scheme "App Staging"\` selects an exact shared Xcode app
  scheme (not the app's URL scheme); unknown names refuse with the available
  choices. The ios.scheme setting names it once for the app; --scheme
  overrides it per run. Without either, Stim keeps a scheme matching the
  workspace/project name, or the sole non-test scheme, then checks the static
  top-level name in app.json against Xcode's schemes; it never runs app config
  or picks from an ambiguous list. If selection fails, pass --scheme, set
  ios.scheme, or share the scheme in Xcode. Explicit schemes get their own
  artifact keys, build locks and Xcode build directories; Stim finds the app
  from Xcode's resolved build settings and refuses ambiguous products. The
  older Expo buildCacheProvider tier is skipped for explicit schemes, since a
  provider may key only on the fingerprint.

INSTALL AND LAUNCH
  Both platforms store the artifact verbatim, so its hash is its identity,
  and an artifact the device already holds is not installed again. Stim proves
  identity first (on iOS by hashing both bundles; on Android from the APK's
  signed tail, verified once with apksigner and kept in apk-signed-tail.json
  beside the cached APK, else \`pm path\` and \`sha256sum\` of the whole
  installed APK):

    install     unchanged (stim-app already has this build) (0.4s)
    install     dev client prepared (0.9s)

  The second line is the Expo dev-client simulator setup, which runs only
  after a real install or for a scheme approval the device record lacks
  (\`stim guide facts devmenu\`). Without proof (not installed, a split
  install, a probe or tool failure) the run installs as always. A release run
  swaps this workspace's JS into a copy of the artifact, so it always
  installs. --json carries installSkipped.

  A running app is restarted, like Xcode's Run: Stim stops it and launches it
  fresh, so launch verification sees a new bundle request. In-app state from
  the previous session does not survive:

    launch      com.example.app restarted running app (was pid 4242) (0.9s)

  A stop that fails refuses the launch. When the process list cannot be
  read, Stim launches with a flag that replaces any running copy and claims no
  restart. \`ios --device\` relaunches through devicectl, and remote targets
  through \`agent-device open --relaunch\`.

RUNTIME STATE
  Runtime state lives outside the project tree under
  $STIM_HOME/workspaces/<project>--<digest>/ (default ~/.stim/workspaces/).
  The counters \`stats\` prints live in $STIM_HOME/stats.json, one bucket per
  project and platform plus a machine-wide one, with the last 10 successful
  runs per project, platform and cache outcome (plus the last 10 that set up
  their device) that size \`status\`'s build estimate. The running build is
  the activeBuild key of the workspace's state.json, cleared when the run
  exits. No .gitignore entry is needed. expo prebuild generates native
  sources and pod install can update Podfile.lock: review those changes
  before committing.

  What Stim adds to each build (Xcode compilation cache, Gradle build cache,
  ccache, the shared Metro store), doctor's build checks and the source
  checkout repairs of doctor --fix: stim guide lifecycle build-setup.

OPTIONAL CACHE WARM-UP FOR REPEATED NATIVE WORK
  When several native worktrees are coming, build the source checkout once to
  seed the shared caches before warming the linked worktrees. Skip this for
  one-off or JavaScript-only work. For local simulator or emulator work, run
  these in the source checkout's app directory, following the ownership and
  consent rules in guide agent:

    stim doctor --platform ios        # or: --platform android
    stim start
    stim ios                          # or: stim android
    stim stop`,
    },
    'build-setup': {
      summary: 'compiler, Gradle and Metro caches Stim adds, Android CAS, doctor build checks and repairs',
      body: () => `WHAT STIM ADDS TO EACH BUILD
The shared caches need no project-file edits. The defaults below can be changed
with machine or project optimization settings; see \`guide settings\`:

  ios      xcodebuild carries COMPILATION_CACHE_ENABLE_CACHING, a shared
           COMPILATION_CACHE_CAS_PATH and a clang prefix mapping of this
           workspace's root, so compiled output crosses worktrees with no
           Podfile post_install block. Swift joins in, with its own prefix
           mapping, once xcrun swift reports 6.4 or newer (Xcode 27) and
           react-native is 0.87 or newer; the cache line names Swift on or
           off and why. Xcode still excludes Swift targets built without
           explicit modules; the post-build cache line counts those.
           Xcode 26+ only, and skipped entirely when the project
           configured ccache (the two defeat each other).
  android  gradlew carries --build-cache, so task outputs cross worktrees with
           no org.gradle.caching=true in gradle.properties. Debug builds also
           carry -PreactNativeArchitectures=<target ABI>, using the owned
           emulator system-image ABI or the physical device's primary ABI.
           Unknown targets and local Release builds stay universal.
  ccache   the same gradlew run carries an absolute
           CMAKE_C_COMPILER_LAUNCHER / CMAKE_CXX_COMPILER_LAUNCHER plus
           CCACHE_DIR, CCACHE_BASEDIR, CCACHE_NOHASHDIR, CCACHE_SLOPPINESS
           and CCACHE_MAXSIZE whenever a ccache binary is on PATH, so the C++
           objects cross worktrees as well. Nothing is set when ccache is
           absent, or when the project passes a CMake compiler launcher of
           its own.
  start    the dev server gets a shared Metro FileStore APPENDED to whatever
           the project configured -- in-process on a bare project, and through
           Expo's config override on SDK 54+. Expo SDK 53 and older use their
           normal Metro cache. Turn it off machine-wide with
           { "optimizations": { "metroSharedCache": false } } in
           ~/.stim/config.json; see \`guide settings\`.

Every Stim Android build uses a CMake staging profile, including the default
ccache mode. The first run with this layout configures a separate build tree;
changing modes selects another profile. See \`guide settings\` for cleanup.

Each reports its cache setup. \`stim doctor\` checks missing or stale setup
when a build is blocked or slow. It reports what Stim cannot handle itself
(ccache absent from PATH or a .cxx that predates the
launcher, a fingerprint no fresh worktree reproduces, a provider on a key this
SDK ignores) and settings for builds outside Stim.

IOS DEBUG ARCHITECTURES
Doctor reads Xcode's effective Debug simulator settings for app targets and
generated Pods, including xcconfig inheritance and SDK-specific overrides.
It warns when ONLY_ACTIVE_ARCH=NO leaves multiple architectures after ARCHS,
VALID_ARCHS, and EXCLUDED_ARCHS are combined. A Podfile post_install helper can
cause this even when the app target already uses ONLY_ACTIVE_ARCH=YES.
Review that override for local Debug builds; preserve intentional Release and
distribution settings. Regenerate Pods through the project's normal workflow
after changing a helper, then rerun \`stim doctor --platform ios\`.
Doctor never evaluates Podfile Ruby or changes architecture settings, including
under --fix, which installs Pods only for the source checkout repairs below. This inspection runs only in doctor, with
30 seconds per Xcode query and 60 seconds total. Missing generated projects,
failed metadata queries, and unresolved settings produce an unverified note
rather than an architecture warning or a verified clean result.

PREBUILT REACT NATIVE FLAVOR
\`ios-pods-flavor\` (a note) fires in a linked worktree when the source
checkout's ios/Pods/React-Core-prebuilt, ReactNativeDependencies or hermes-engine
\`.last_build_configuration\` names Debug or Release and differs from the
configuration this workspace builds (ios.configuration, else Debug), and the
worktree has the same marker. React Native's build phase then re-extracts the
prebuilt frameworks from Pods/*-artifacts on the worktree's first build, which
writes about 1 GB of unshared disk (the Debug core is about 640 MB) and
spends extraction time that the copy-on-write Pods clone otherwise avoids.
Build the source checkout once in the configuration the worktrees build
(\`stim ios\` there, or with --configuration) before warming more worktrees.
Projects without these markers, other configuration names, and the source
checkout itself are not flagged. \`worktree warm\` prints the same advice as one
"carry" line on stderr. --fix does not build the source checkout: a build needs a
simulator, a build slot and several minutes, so it prints one \`flavor\` line saying
it did not repair this and leaves \`stim ios\` to you.

SOURCE CHECKOUT REPAIR (doctor --fix)
Worktrees clone node_modules, ios/ and ios/Pods from the source checkout only
while it is in a state Stim recorded. Doctor reports four problems there, and
--fix in a terminal repairs each after printing its cost and asking [y/N], one
step at a time (no new flag):
  1. A stale or missing dependency tree: the lockfile's install command, the one
     \`worktree warm --refresh\` runs (\`npm ci\` deletes node_modules first).
  2. Broken links under ios/Pods, or Pods that do not match Podfile.lock:
     \`pod install --clean-install\` (plain \`pod install\` when nothing is
     broken). On CocoaPods's "could not find compatible versions" conflict with
     Podfile.lock it runs \`pod update <names>\` for only the named pods, then retries
     the clean install once if links stay broken. It never edits a Podfile.lock
     that git tracks: when git tracks ios/ it stops and prints the manual command.
  3. \`source-prebuild-record-ios\` or \`source-prebuild-record-android\` (costs
     time): an Expo app's gitignored ios/ or android/ has no finished Stim
     prebuild record, or one that no longer matches the current fingerprint, so
     \`worktree warm\` leaves the directory out and every worktree generates it
     again (on iOS with its own Pods, about 1.5 to 2 GB each). The repair runs the
     same prebuild step, then on iOS the same pod install, that \`stim ios\` runs,
     without compiling, then fingerprints again and records it under the rule a
     build uses: never when a config input changed while it ran, which it says. An
     unreadable record is skipped by --fix and keeps the manual remedy in the
     report. A tracked native directory is part of the fingerprint and needs no
     record.
  4. The prebuilt React Native flavor note above, which only a build changes.
Later steps skip when the dependency step is declined or fails. Without a terminal
(--json, a pipe, Desktop, the API) every step is announced with its manual command
and none runs (exit 0). A refused or failed step exits 1. Steps refuse while a \`stim ios\`, \`android\`, \`start\` or other
run holds the source checkout's workspace (its native-run.lock and in-use checks),
and while a \`worktree warm\` holds the repository's warm claim. Doctor never
switches a branch or edits a tracked file; the install commands write only what
the project's own install writes. Progress goes to stderr, so \`--json --fix\`
still prints one payload.

WHY ANDROID NEEDS CCACHE, AND WHAT IT COSTS
Every AGP CMake task is uncacheable by Gradle, so --build-cache serves not one
C++ compile. Without a launcher a fresh worktree recompiles every translation
unit, which on a React Native app with native modules is most of a first build.
The shared objects live at $STIM_HOME/ccache.noindex (default ~/.stim/ccache.noindex), which is
registered for \`gc\` and prunes itself at CCACHE_MAXSIZE.

CCACHE_BASEDIR rewrites paths under the workspace root relative to the compile
directory and CCACHE_NOHASHDIR keeps the working directory out of the hash;
together they are what lets an object built in one worktree match in another.
The trade-off is the same class as the iOS CAS one: an object reused from
worktree A carries A's directory as its DWARF comp_dir, so a debugger stepping
into reused C++ resolves sources against that path.

When Stim supplies ccache, its Gradle init script defaults Android app and
library CMake builds to CMAKE_DISABLE_PRECOMPILE_HEADERS=ON. PCH inputs can
retain a previous worktree's paths even with upstream timestamp fixes, causing
the header and its consuming objects to miss. Compiling ordinary headers
instead favors reuse across worktrees at the cost of a slower cold C++ build.
This does not edit dependency sources or change iOS builds. Without Stim's
ccache setup, auto PCH behavior is unchanged. Explicit optimizations.android.pch
on/off applies with any compiler cache selection. A module with an explicit
CMAKE_DISABLE_PRECOMPILE_HEADERS argument in its default config, build types,
or product flavors keeps that choice; CMake target-level PCH overrides also
take precedence. Direct Gradle builds do not receive Stim's init script.

EXPERIMENTAL ANDROID CAS
optimizations.android.compilerCache="cas" with android.casToolchain under the
same optimizations object selects a private Apple Clang toolchain manifest
on macOS. STIM_ANDROID_CAS_TOOLCHAIN also selects CAS in auto mode. It retains
PCH and replaces the ccache setup for that invocation.
Compiler results live under $STIM_HOME/android-cas/<toolchain-id>; APK cache
keys include that ID. This is a development prototype requiring a compatible
linker and NDK copy, not an automatically installed backend. Because the
manifest lives outside the repository it can rot: when the setting holds any
value that is not an absolute path, or the manifest it names is missing or
unreadable, the build warns once naming the setting and the file it came from,
then compiles through the cache the selection leaves -- ccache, or none when
compilerCache is none. It never refuses. See
https://stim.appandflow.com/docs/android-cas for setup, evidence, and limits.
Compiler/PCH modes have separate generated directories under each module's
.cxx/stim-<profile> (.cxx/<first 4 profile characters> on Windows, or custom
staging root). Switching modes in Stim selects
the matching directory; direct Gradle builds keep their own configuration.
Generated CAS directories still depend on Stim's environment and adapter paths.

For older, unprofiled builds, the launcher persists in the project. AGP writes
it into each
.cxx/**/CMakeCache.txt on the first configure, so a plain \`./gradlew\` in that
checkout also compiles through ccache -- and a .cxx configured BEFORE the
variables existed can keep compiling without them until it is cleared once.
\`stim doctor\` reports stale configurations in this checkout's app and installed
native modules. Stop native builds, then run \`stim doctor --fix --platform android\`:
it removes only affected ignored, untracked legacy .cxx configurations and
reruns the diagnostics. Managed profiles and disabled compiler caches are
left alone. A cas selection Stim cannot use resolves to ccache, so that
checkout's legacy configurations become eligible for the same repair. A config
the repair cannot read repairs nothing. The next build recreates legacy output. It refuses directories
outside the checkout and configured custom launchers. Shared ccache entries and
source files are preserved. Its cache-lock check cannot detect --no-build-cache,
release-swap fallback, or direct Gradle builds; stop all native builds and keep
them stopped until repair finishes.
Run it before copying the checkout into worktrees.`,
    },
    concurrency: {
      summary:
        "waiting on another workspace's build, --no-build-cache, concurrency.maxBuilds, maxDevices, maxTests and testWorkers, stim test, stim build",
      body: () => `ONE COMPILE PER FINGERPRINT, ACROSS EVERY WORKSPACE
  The cache makes the SECOND workspace on a commit free -- but only once the
  first has finished. Three agents starting within the same minute all miss it,
  and without this all three compile the same app at once, fighting for the
  same cores. So when both cache levels miss, the run takes a LOCK on
  <fingerprint, platform> (a directory under ~/.stim/build-locks). Exactly
  one workspace compiles; the others print

    build       /w/app-412 is already building a3f9b1.. (pid 41233) -- tail ... -- stim guide lifecycle concurrency
    build       waiting on /w/app-412 (pid 41233, 4m elapsed) -- tail ... -- stim guide lifecycle concurrency
    build       waited 12m41s for /w/app-412's build -> installed from cache -- stim guide lifecycle concurrency

  and install the artifact the builder stored. They report cacheHit: "local"
  plus waitedForBuild: { pid, ms }.

  Native preparation can move the builder's cache key. A released lock with no
  artifact at the original key does not prove the build failed. The waiter
  rechecks after its own native preparation; a matching post-preparation cache
  hit retains waitedForBuild. Artifacts remain stored only under their final
  fingerprint, never under the old key.

  Nothing can deadlock on it. The lock records the holder's process IDENTITY,
  so a builder that crashes, is killed, or whose build simply fails frees it:
  the waiters see a released lock with no artifact, and one of them takes over
  and builds. The xcodebuild, Gradle, pod install or expo prebuild it spawned
  is recorded on the lock, its build slot and the workspace's native run, so a
  builder killed while that tool keeps running (SIGTERM to the stim pid alone)
  frees them only when the tool exits. A recycled builder pid reads as a gone
  builder, and a builder busy in a long synchronous tool call reads as live --
  age is never a reason to take a lock. A state that cannot be decided (a
  truncated claim, an identity token that does not decode, a builder killed
  between spawning its build tool and recording it, a recorded build tool
  whose pid was since reused) is STIM_CLAIM_REFUSED: Stim names the claim and
  the command that removes it rather than guessing. A process whose own identity
  cannot be captured takes no lock and no slot, and refuses with
  STIM_CLAIM_UNAVAILABLE rather than building unprotected. The
  other waiters keep waiting for that holder. All replacement builders share
  one ~90-minute deadline, including lock acquisition between waits; reaching
  it returns STIM_BUILD_WAIT_TIMEOUT naming the current holder and lock.

  --no-build-cache looks nothing up -- not the local cache, not either
  provider -- and takes no lock and never waits, because it asked for a compile
  of its own. It still STORES the result, over the entry it was told not to
  trust, and still uploads it. Use it when a cached artifact is suspect; the
  --json payload reports cacheSkipped: true so a caller can tell that run apart
  from a plain miss.

ADMISSION: DERIVED CONCURRENCY LIMITS
  Every native build and every boot of an owned simulator or emulator takes a
  slot. The caps are derived from the machine; MACHINE-level settings under a
  top-level \`concurrency\` key in ~/.stim/config.json (or STIM_MAX_BUILDS /
  STIM_MAX_DEVICES) override them, and 0 or unset means the derived value:

    concurrency.maxBuilds   how many builds COMPILE at once; derived
                            max(1, floor(CPU cores / 6)). It is a semaphore
                            of N slots (~/.stim/build-slots). A run takes a
                            slot AFTER the single-flight lock -- a workspace
                            waiting to install another's identical artifact
                            never burns a slot -- so it caps distinct compiles,
                            not waiters. stim-server's offloaded builds take
                            the same slots. A dead builder frees its slot
                            within a poll (process identity, like the lock).

    concurrency.maxDevices  how many Stim-owned devices are BOOTED at once;
                            derived max(2, floor((RAM - 4 GB) / 1.5 GB)),
                            counting sims that are booting, emulators adb lists
                            in any state, and devices other runs are booting.
                            A workspace's own booted or booting device
                            bypasses the queue.

    concurrency.maxTests    how many stim test runs run at once on this
                            machine; derived max(1, floor(CPU cores / 6)).
                            It is a semaphore of N slots (~/.stim/test-slots)
                            that never counts against concurrency.maxBuilds.
                            A run past it waits in arrival order in
                            ~/.stim/test-waits and shows in status as a
                            daemon.testWaiting entry; a running one shows as
                            capacity.tests and a "tests" status line.

  STIM BUILD: stim build rust [-- <args>] runs cargo build from the nearest
  Cargo.toml, and stim build -- <command> any build that launches no app, under
  a build slot. It waits as stim test does (--wait, --no-wait), sets
  CARGO_BUILD_JOBS and sccache unless set, stops the command's process group on
  a cancel and exits with its status. A Stim build inside it takes no slot.
  --remote <machine>|remote-only|remote runs it under a build slot of a machine
  that approved test runs; what it builds stays there.

  STIM TEST: stim test runs detected kinds (js, then rust), skipping rust if
  the test script names cargo or cargo is absent locally and js can run.
  Explicit rust or Rust-only without cargo refuses with STIM_BAD_ARG.
  stim test <kind>... runs named kinds in order and returns the first failure.
  js uses the nearest package.json test script; rust uses cargo nextest run
  when .config/nextest.toml and cargo-nextest exist, else cargo test, from
  the nearest Cargo.toml; macos, for a Package.swift with .testTarget( here or
  above, swift build --build-tests under a build slot, then swift test,
  never on a worker; test.macos.command replaces both.
  After --, pass args to one kind (macos: swift test) or a whole command
  (no shell or stdin). stim test --list [--json] lists kinds. A run takes a slot
  (--wait <seconds> bounds the wait, else at most 90 minutes; --no-wait
  refuses a full cap with STIM_AT_CAPACITY), then picks a worker count:

    workers = floor((cores - 1) / concurrency.maxTests), times cores / load1
              when the 1-minute load is past the core count, at least 1

  concurrency.testWorkers above 0 replaces the formula: each run passes
  exactly that count, with no load reduction, and the line says so. It caps
  the runs Stim sizes at maxTests x testWorkers workers, nested runs aside.

  Jest and Vitest get --maxWorkers=<n> only when Stim can tell nothing else
  sets workers or a serial run: the command runs jest or vitest directly (also
  behind npx, bunx, pnpm exec, or pnpm or yarn with no script of that name,
  yarn without --; the flag goes before any --), or the test script is a plain
  jest or vitest command with no --. The command must name no worker, config,
  preset, project, workspace, --pool, --poolOptions.* or file-parallelism
  option, and no jest, vitest or vite config up to package.json (or its jest
  key) may name workers, pools, serial runs or projects, spread an object,
  import a module other than Node's, vite's or vitest's (jest's as types), or
  set a preset other than React Native's or jest-expo's. Vitest 1.3 to 3.2.3
  also get --minWorkers=1; older or unknown versions get nothing. node --test
  gets --test-concurrency=<n> right after --test, or appended to a test script
  that is node --test with no test file, unless the command or NODE_OPTIONS
  sets it. cargo test gets CARGO_BUILD_JOBS and RUST_TEST_THREADS (no arg
  changes); cargo nextest run gets CARGO_BUILD_JOBS and --test-threads; swift
  test gets --jobs, and --parallel --num-workers unless a test imports Testing. Explicit
  flags, env, build.jobs or nextest test-threads leave it unchanged, as do
  unknown commands. Cargo uses sccache unless wrapped, incremental, or
  no matching daemon is available. SCCACHE_CACHE_PROC_MACROS=0 stops it
  caching proc macros. Worktrees share the crates of dependencies, not the
  workspace's own.

  The command runs in its own process group, with no stdin, so a watch run has
  no prompt and holds its slot until stopped. SIGINT, SIGTERM and SIGHUP reach
  the group, which gets SIGKILL after a grace of at most 10s, or on a second
  interrupt; a cancelled run exits with the signal's code. The slot frees once
  the group is empty; what the command leaves there gets SIGTERM, then
  SIGKILL, and a killed stim keeps the slot held. A process that leaves the
  group (its own session, a detached server, a simulator the system starts)
  does not count. STIM_TEST_RUN names the slot claim: a stim test inside it
  takes no slot while that claim is held, and runs in the caller's group;
  under env -i it loses the claim and queues behind its outer run. Windows
  refuses stim test.

  --remote <local|auto|remote|remote-only|machine>, or test.remote, places
  the run. auto, the default, sends it to a paired machine that approved test
  runs (stim setup --test) when every slot here is taken, load per core is at
  or above server.maxLoadPerCore, or a detected kind is unavailable on this
  host. Remote runs prefer the worker using this checkout, then one with
  a copy. Builds and tests of the checkout wait there in arrival order
  without holding a slot. Under remote-only or a machine name a run also
  waits for a free slot there, in order with the worker's own runs, bounded
  by --wait and --no-wait as here. Ctrl-C cancels the wait.
  The worker syncs the files git does not ignore
  (no build output or .env), installs dependencies, and relays output and exit
  status; a refusal before the command starts runs it here, except under
  remote-only or a machine name.

  Beyond the caps, at most 2 boots run at once in a Stim home, and no boot
  starts while the stim-daemon's last tick measured macOS memory pressure
  critical, or warning with under 2 GB available. A boot that needs a new
  simulator or emulator creates it inside its slot, and the shutdown and boot
  that change a simulator's slimming stay in that slot.

  remote.easBuildFallback sends a missed build past maxBuilds to EAS Build
  instead of the queue (guide lifecycle eas).

  A run past a cap WAITS in arrival order per resource: builds in
  $STIM_HOME/build-waits, boots in $STIM_HOME/device-waits. A waiter takes a
  freed slot only when every run ahead of it has one, and the stim-daemon
  wakes the oldest waiter as soon as a build or boot finishes; without a
  daemon each waiter polls (1s for builds, 2s for boots). A waiter keeps its
  position when stimd exits and another starts: the order lives in those
  directories, and it reconnects on its next poll. Runs
  behind the head of the boot queue reuse the last device listing while it
  is under 10s old instead of listing again, and a boot starts only on a
  listing taken under the admission lock. A waiting boot reads the device caps
  again on every poll, so raising concurrency.maxDevices or a per-platform cap
  admits it on its next poll, and lowering one holds back boots not yet
  admitted but never stops a device that is already booted. A waiting build
  reads concurrency.maxBuilds again on every poll the same way, and a lowered
  cap never stops a build that holds a slot. Every 10s a waiting
  run prints its queue position and what it waits for:

    build       waiting for a build slot: queue position 2 of 3, all 1 in use, 40s elapsed -- stim guide lifecycle concurrency
    device      waiting for a device slot (8/8 devices booted, the derived device cap of 8; set concurrency.maxDevices to override) held by app-a, app-b: queue position 1 of 1, 10s elapsed -- stim guide lifecycle concurrency

  When concurrency.maxDevices sets the cap, the line names that setting instead.

  A waiting run never refuses while its position improves or every holder
  ahead of it is alive: a slot claim whose process is live, or a device the
  listing shows. It refuses with STIM_AT_CAPACITY and the queue state after 90
  minutes, or once a holder cannot be verified (an unresolved slot claim, or a
  device listing that fails) for max(10 minutes, position x 5 minutes). A boot
  held only by memory keeps waiting while the ladder reclaims.
  \`--wait <seconds>\` bounds a device wait instead; \`--no-wait\` or
  \`--wait 0\` refuses at once and cannot jump queued runs. iOS waits
  beside its build, including a run that creates its simulator: it builds for
  any simulator and installs on the one it creates in its slot. Stop cancels a queued run and releases its ticket.
  Status JSON adds build.waitingFor independently of phase: { kind:
  "device-slot" | "build-slot", inUse, max, since, position, resource }, and
  the top-level daemon.waiting lists every waiting run. Positive
  deviceSlotWaitMs is recorded beside slotWaitMs in compiling run placements;
  every device wait also records a capacityWaits event in stats.

  RECLAIM: while a run waits to boot because the booted devices fill a cap,
  the stim-daemon shuts down, once per tick, the longest-idle booted owned
  device of another workspace that has had no activity for 2 minutes and has
  no blocker (driver, lock, lease, build, live web share, recent input or
  window use), then wakes the waiter. A device only an agent-device session
  drives needs 10 minutes since that session's last command instead, and one
  whose last command cannot be dated is never reclaimed. It shuts down through centralized
  teardown and never deletes; the device's workspace records "reclaimed for
  a waiting run". A device a web share keeps booted, live or stopped for now, is never reclaimed:
  the waiter keeps waiting, and its progress line names the share
  ("<workspace> stays booted: it has a live web share ..."). daemon.mode
  report logs the device it would reclaim and acts on nothing. With no
  daemon, waiters wait without reclaim.

  A listing failure under a set cap leaves the count unknown and admission
  refuses with STIM_NO_DEVICE; under the derived cap alone the boot goes ahead
  with only the boots in flight counted. Unresolved wait or boot claims refuse
  with the claim code and the command to remove that exact claim.

    concurrency.maxIosDevices      booted owned iOS simulators at once.
    concurrency.maxAndroidDevices  booted owned Android emulators at once.
    concurrency.maxMacosApps       local or hosted macOS apps at once.
                            Each is 0 (no per-platform limit) unless set, and
                            each only tightens: a run must fit its platform's
                            cap AND concurrency.maxDevices. maxDevices counts
                            simulators and emulators together, local and
                            hosted, and counts hosted macOS apps as a pool of
                            their own, so a macOS app is bounded by
                            maxMacosApps and by maxDevices as set (a derived
                            maxDevices does not bound macOS apps), and never
                            adds to the simulator and emulator total.
                            Local admission applies the iOS and Android caps
                            with the same queue; a waiter held back only by
                            its own platform's cap does not hold up a waiter
                            of another platform, and reclaim for a full
                            platform cap only shuts down devices of that
                            platform. Hosted admission on a worker (offer and
                            reserve) applies the caps as set, counting the
                            worker's local devices too. Local \`stim macos\`
                            counts running owned app workspaces in this Stim
                            home in a separate pool from hosted reservations.
                            At capacity it refuses immediately. A refusal
                            names the full limit, its count and its cap.
                            Status JSON capacity.platformDevices reports
                            { max, inUse } for each of ios and android whose
                            cap is set.

  \`stim status\` shows capacity.builds and capacity.devices with their
  holders, booting devices marked booting. \`stim gc --dry-run\` reports stale build
  slots the way it reports stale build locks, and \`gc\` clears them.
  Set a cap with \`stim settings set concurrency.maxBuilds 2\`, by editing
  ~/.stim/config.json, or via the env vars (see \`guide settings\`).`,
    },
    budget: {
      summary: 'the pressure level, the ladder that reclaims under it, the dormant stage, and STIM_LOW_DISK',
      body: () => `PRESSURE: ONE LEVEL, ONE LADDER (ON BY DEFAULT)
  Each stim-daemon tick (every 60s, 5 min in a quiet home at normal, and
  when a run asks) checks memory and free space on the volumes holding
  $STIM_HOME, the storage directory, the build worker root or the Metro cache.
  Registering a project adds no volume. Low space on another disk holding
  owned simulators or AVDs triggers no cleanup, but pool limits and idle
  and dormant rules still apply.

    normal    otherwise
    high      free disk under disk.minFreeGb (default 10% of volume, clamped
              to 40-100 GB) on any measured volume, macOS memory pressure warning for
              10 minutes, or available memory under 10% of RAM
    critical  free disk under disk.criticalFreeGb (default 3% of volume,
              clamped to 15-30 GB), or under disk.hardFloorGb when that is
              higher, or macOS memory pressure critical

  The daemon line of \`stim status\` and \`daemon.pressure\` in its --json show
  the level and why. Above normal, the tick runs the ladder in the order below,
  by yield (rung numbers stay), until the level clears. Its disk rungs, the
  hourly dormant step and automatic maintenance take turns in one background
  task, so a pass waits at most one unit of them, or a minute more at high (a
  hard-floor pass first);
  after a pass that freed no bytes (at high with normal memory, under 100 MB),
  the next waits 4 times its length (max 15 min; 1 min at critical) unless
  pressure rose, a volume lost 2 GB (a critical one 256 MB) or a run asks.
  Each rung measures again before it acts, never touches a
  workspace with a blocker (a build, a driver, a lease or lock, a live web
  share, a hosted placement, unreadable evidence, maintenance.keep), and
  generally takes the longest-idle workspace first. Disk rungs take only what lies on a
  short volume (stim gc --pressure: every volume):

    0. memory only: booted parked simulators shut down
    2. parked devices: at high the oldest deleted until the level clears, at
       critical all of them
    3. shared caches: at high the build and Metro caches trimmed least
       recently used first to half their caches.*MaxGb caps (the compilation
       cache, which can only be emptied whole, emptied once over half its
       cap); at critical the Metro and compilation caches emptied, the build
       cache trimmed to the entries a workspace, parked device or build still
       uses, the fingerprint index and memo emptied, and every other cache
       Stim registered emptied whole (ccache, the macOS artifact
       cache, the React Native and Android caches), except
       report-only caches, caches inside a workspace, a folder that is or holds
       HOME, TMPDIR or STIM_HOME,
       caches outside a scoped STIM_HOME and one a build holds. At high each
       capped cache is sized with a bounded walk, and one whose walk fails is
       kept; at critical nothing is walked. Then the Cargo trims (\`guide cleanup
       disk\`), largest target first by its last recorded size, each only while
       its own volume is still short, even when a cache step failed
    1. idle stage: memory pressure idles every workspace idle 2 minutes or
       more now (\`guide metro\`, IDLE STOP), disk pressure alone at
       idle.minutes (at most 15 at critical); only disk pressure deletes the
       outputs of the workspaces it stops, on a short volume; outputs of
       stopped workspaces go after 2 idle hours at high or 2 minutes at
       critical, but an unregistered checkout whose
       only output is a Cargo target/ is not read
    4. dormant stage now: at high for workspaces idle 10 minutes, at critical
       for workspaces idle 2 minutes, their owned devices deleted and logs
       archived; their build outputs and dependencies stay (DORMANT STAGE)
    6. idle Gradle and Kotlin daemons, an unused watchman (over 2 GiB, or over
       1 GiB under memory pressure), unpinned Gradle versions unmodified for
       maintenance.gradleVersionIdleDays (at critical every unpinned one), Stim
       TMPDIR leftovers unmodified for 24 hours, and the worktree trash;
       automatic maintenance's daily sweep runs this rung at normal
    8. critical only: every device recording not
       being written, except those of workspaces pinned with maintenance.keep
       or in use, and archived logs, recordings and retained agent actions
    9. at high and critical, never in a STIM_HOME-scoped home and never in
       the in-process ladder a build command runs at disk.hardFloorGb: first
       Node versions, rustup toolchains and Android NDKs no known project uses
       (stim guide cleanup gc), then caches Stim does not own (stopping at high
       once the high target clears), each through the tool's own command and
       only when that tool is installed and no process of that tool runs, each
       listed with its size before and after: \`npm cache clean --force\`,
       \`yarn cache clean\`, \`pnpm store prune\`, \`bun pm cache rm\`,
       \`pod cache clean --all\`, \`ccache --dir <dir> --clear\`, \`brew
       cleanup --prune=all\`, and, which Stim removes itself because the tool
       has no command, npx folders no running process names, Yarn 2+'s global
       cache, Gradle's shared caches (caches/modules-2, caches/transforms-N,
       caches/<version>/transforms and caches/build-cache-N under
       GRADLE_USER_HOME), SwiftPM's cache, Xcode's CompilationCache.noindex,
       Cargo's registry/src and git/checkouts, sccache's local cache and React
       Native's downloads except spm-artifacts, those only while no Stim build
       lock or build slot is live or unresolved and no matching tool process
       runs, by renaming the directory aside to a .stim-delete-* sibling on
       the same volume and deleting it; rung 6 stops the idle daemons first).
       npm, Yarn and pnpm caches are found by path (npm_config_cache or ~/.npm,
       YARN_CACHE_FOLDER, PNPM_HOME/store, else the platform default), so no
       package manager runs on a dry run, and the clean commands run with
       COREPACK_ENABLE_NETWORK=0. It also removes Android system images no AVD
       uses once past the pressure-scaled staleness age (3 days at high, 1 day
       at critical; 14 days in the normal sweep), through sdkmanager
       --uninstall, while no emulator or SDK tool runs. At critical,
       ~/.cache/exact, Bun's cache while its global store is used, a
       .pnpm-store beside known projects, React Native's spm-artifacts and
       Sentry's xcframeworks, which app builds link into, are only reported,
       with the command that removes them, and never deleted. Only the
       stim-daemon and \`stim gc\` run this rung. The daemon paces high and
       critical on separate hourly clocks so a high run never blocks an
       immediate critical escalation.
   10. at high and critical: node_modules and ios/Pods from idle linked
       worktrees (dormant for idle.dormantDays first; at high min(2 days,
       idle.dormantDays), at critical 2 minutes), when a safe dependency mark,
       refreshed by the rung when it runs, and measured private size above
       disk.criticalDependencyMinGb (1 GiB) exist. Largest private size first
       in each tier, only while the volume is still short for that level.
       Then, last, the same trees of main checkouts (at high min(5 days,
       idle.sourceDormantDays), at critical min(1 day,
       idle.sourceDormantDays)), unless idle.sourceDormantDays is 0. Freed
       bytes are the gain on that volume.

  A level raised only by memory runs only what frees memory: rung 0, the
  idle stage of rung 1, which shuts devices down, and the Gradle daemons and watchman of
  rung 6.
  Memory never refuses: it holds boots (\`guide lifecycle concurrency\`).

  Every action that was taken, planned or failed goes to $STIM_HOME/daemon/daemon.ndjson and to the workspace's
  metro.ndjson as a pressure_action record with its reason, bytes freed and
  the command that brings back what it removed; a build output deletion that freed nothing and a planned action that measured nothing go to daemon-recent.ndjson instead of daemon.ndjson. A kept target is not logged each tick; the
  daemon snapshot and \`stim gc --dry-run\` list it with its reason. daemon.mode report logs each
  action it would take and acts on nothing; daemon.mode off runs no rung.
  Each pass also writes a pressure_pass record: per volume, the free bytes
  the ladder measured first and last and freeDeltaBytes, the volume's net
  change, which other writers move too, so it can be negative. bytes counts
  clones in full and rebuilt outputs again on each pass.
  \`stim gc --dry-run\` shows what a run would do now, with
  sizes; \`stim gc\` runs the ladder at the measured level,
  \`stim gc --pressure high\` at high whatever the level,
  and \`stim gc --pressure critical\` at critical (\`guide cleanup\`).

  HARD FLOOR: \`start\`, \`ios\` and \`android\` refuse with STIM_LOW_DISK only
  while free disk on the workspace's or $STIM_HOME's volume is under
  disk.hardFloorGb (5 GB) on recheck. They ask the daemon
  for a tick first, or run the ladder themselves when no daemon holds the
  home. With no daemon holding the home, they run
  automatic maintenance and the ladder from rung 2 in the command before
  building, unless daemon.mode is off; the idle stage of rung 1 is the
  daemon's, and a command with no daemon runs it only for owned devices
  whose workspace has no running dev server (IDLE SHUTDOWN below).
  Largest uses lists measured paths only on volumes below the hard floor,
  including up to 12 registered projects and worktrees. It is not a deletion plan.

  BUILD HEADROOM: before a local native compile (ios, android, macos; a cache
  hit or an offloaded build writes little here and is not checked), Stim
  estimates the bytes the compile writes: the median of the project's newest
  10 positive bytesWritten of succeeded, non-hit builds of that platform in the
  last 30 days (\`guide logs\`, BUILD LEDGER), matched by project key so a new
  worktree inherits its project's history. Without history it uses a default
  for the project type and platform, in GB: Expo 6 ios and 6 android; bare
  React Native and Re.Pack 8 and 6; standalone native 4 and 3 (macOS 2); Exact
  20 ios. A project type Stim does not recognise uses the standalone native
  default. They are estimates, not measurements. The target is that estimate
  plus the critical floor (disk.criticalFreeGb, or disk.hardFloorGb when
  higher). Stim checks the Stim home volume for built-in iOS and SwiftPM builds,
  and the checkout volume for Android and plugin builds. Below the target it queues
  headroom on the daemon's disk owner. That run is high level only (rungs 2 to 8, never
  rung 9, so a build does not clear the Gradle caches it is about to read),
  and it stops as soon as the volume, found by its device id, has the target
  free, whether the target is under or over disk.minFreeGb: a target of 24 GB
  on a volume with 22 GB free frees about 2 GB and does not go on toward
  disk.minFreeGb. Other volumes and memory do not count. The request waits
  behind an ongoing pass and rechecks the target when it takes the turn,
  skipping cleanup if earlier work already made room. It never deletes the
  build's own workspace. The run ends after an action that removed something
  leaves the build volume's free space no higher. A 60-second deadline bounds
  async contact, queue, probe and cleanup waits. Inherited synchronous config,
  ledger, Git and project reads can exceed it on a stalled filesystem. A step
  settles before the owner releases its turn. Off mode starts no daemon; report mode does not
  delete. No daemon or an error never falls back to caller-side cleanup. After
  the request ends, finished, failed or past its deadline, Stim reads free space
  once more, with at least 5 more seconds when the deadline is spent. If raw free
  space is below 60% of the estimate, it refuses with STIM_BUILD_HEADROOM. A smaller
  shortfall warns on stderr and the build starts. Without a fresh reading, a
  failed request does not refuse. The hard floor is a separate gate. Headroom
  does something the daemon would not when the target is
  over disk.minFreeGb (a project whose median build is over disk.minFreeGb
  minus the critical floor), when the daemon has not yet run its pass, or
  when it is not running; with the default estimates under the high level
  the daemon's own pass already brings the machine under it.

  DORMANT STAGE: a workspace with nothing running and no activity for
  idle.dormantDays (1; fractions allowed; 0 never) goes dormant and is
  reduced to its minimal size, at every level, by \`stim gc\` and by the
  stim-daemon: its regenerable build outputs are deleted (WORKSPACE BUILD
  OUTPUTS in \`guide cleanup disk\`), its owned simulators and emulators are
  deleted through centralized teardown (the parked pool is untouched), its
  logs are archived when archive.enabled is on, and, for a linked worktree,
  its node_modules and ios/Pods are deleted and recorded, so the next Stim
  command in it restores them with \`stim worktree warm\`, or, when warm
  cannot restore the same versions (its lockfile differs from the source
  checkout's, or the source checkout's dependencies were not installed from
  its own lockfile), refuses with STIM_DEPS_FAILED and asks for an install.
  The ladder rungs, this stage, the caps and the age sweep take linked worktrees
  before source (main) checkouts, longest idle first in each; the idle stage,
  which reaches every workspace with something running, keeps its own order. A source checkout's node_modules and ios/Pods go when it
  has had no activity for idle.sourceDormantDays (7; 0 never; at any level, last
  in this step; no activity means no Stim command, source file write, git write
  or commit, in the checkout and in every Stim workspace in it, registered or
  not; a worktree warm copying from it is activity when the warmed app has a
  Stim workspace in the source, and a running warm keeps it, without moving its
  last use). Runs from or
  works in it means a process whose working directory is in the checkout or
  whose command line names a path in it; reading files in an editor with no
  process there is not activity. A tree of unknown size is not taken at the
  7-day rule (stim gc measures them first, up to 2 minutes, and says why one
  stays unknown). A
  linked worktree listed by git with a symlink at the same relative path that
  resolves into the tree keeps it; links elsewhere in a worktree, and worktrees
  git does not list, are not checked. A checkout's trees are
  deleted in one hold, not all or nothing: each tree is checked on its own and a
  tree that fails a guard is kept while the others go; the survivors get one
  recheck under the claims (the native-run claim of every workspace in it and of
  its root, and its warm claim taken exclusively without waiting), are deleted,
  and the record is written. Afterwards the checkout shows a recent write, so a
  tree left behind waits for its next window; its build outputs follow the one-day rule like any
  workspace's. The deletion is recorded in its workspace: \`stim worktree warm\`
  in a linked worktree then adds to its carry line that the source has no
  installed node_modules or ios/Pods to copy and since when, with the
  installs to run (warm never installs; stim worktree warm --refresh installs in
  the source but also fast-forwards it and refuses when it is dirty or detached,
  then install there by hand). A linked worktree whose own dependencies were deleted and
  recorded can no longer be restored by warm once the source lost them: its
  next native run refuses with STIM_DEPS_FAILED and asks for an install there. \`stim
  status\` prints a source checkout line and --json carries
  sourceDependenciesCleared { at, dirs }, until the directories are installed
  again. The bytes it reports
  as freed are the data directories of the devices it
  deleted, measured before deletion; a device whose size cannot be measured is
  named in the action's detail and left out of the total. A tree under 256 MB
  of its own (private) bytes, a clone or store hard links, and trees whose private size is unknown stay.
  The stim-daemon runs the output step, then the dependency step, hourly
  (dormant_outputs, dormant_dependencies). Outputs need the full evidence for
  every workspace: no Stim command, source or git write, and no process in the
  checkout (such as a Gradle or cargo build) for idle.dormantDays; git
  worktree lock keeps them. Each is measured, then rechecked and removed under
  the workspace's claims; a Cargo target/ goes whole unless a build used or
  locks it, and the Metro store every worktree of the app shares stays. For an
  app inside a larger checkout, activity anywhere in that checkout counts.
  Where processes cannot be listed (always on Windows) nothing goes.
  Still kept: a workspace in use, with a running dev server or build, leased,
  locked, driven, hosted, pinned by maintenance.keep or with idle.minutes 0,
  and a path that cannot be proven. \`stim status\` shows a dormant
  stage line, and --json \`dormantStage\` { at, dormantDays, deletedDevices,
  archived }, until the next Stim command in it. When it deleted a device, the next
  \`stim ios\` or \`stim android\` creates one; with none deleted, \`stim
  revive\` resumes the workspace while its dev server's idle stop or a
  native-process launch survives.

  IDLE SHUTDOWN (60 MINUTES BY DEFAULT): once a workspace has had no activity
  for idle.minutes, the stim-daemon shuts its owned simulators and emulators
  down together with its dev server, in the idle stage (\`guide metro\`, IDLE
  STOP), whether or not a dev server runs. Its build outputs stay unless disk
  is short on their volume, and go at idle.dormantDays, in the age sweep once
  unused for maintenance.olderThanDays, or when all workspaces' outputs
  together pass maintenance.workspaceOutputsMaxGb. A device stays booted while it is
  driven, locked or leased, while a build runs in its workspace, while a web
  share of its workspace is live (\`guide share\`), and while its activity is
  unknown. Activity is the workspace's Stim commands and native
  runs, Metro requests, agent-device actions, input a stim-server client sent
  to the device (the phone app's or Stim Desktop's controls; frames streamed
  without input do not count), a stim device lock, and, on macOS, a person
  using the device in the frontmost Simulator, Device Hub or emulator
  window (guide metro). Device logs
  and in-app logs never count, whatever the device's last launch. The idle
  stage rechecks under the workspace's native-run lock and shuts devices down
  through the same teardown as \`stop\`: never deleted, and physical devices
  are never touched. It records deviceIdleShutdowns in state.json, so \`stim
  status\` shows "shut down after 60m idle" on the device until the next
  \`ios\`, \`android\` or \`revive\` run boots it again. With daemon.mode off,
  stimd checks each workspace whose dev server it runs on every tick and
  shuts its devices down after idle.minutes. With no daemon, nothing times a
  device whose workspace has no running dev server. Change the clock with
  \`stim settings set idle.minutes <minutes> --scope machine\`; 0 turns idle
  and dormant off, and an explicit 0 stays 0.

  The thresholds apply in every Stim home, a STIM_HOME one included. Change
  one with \`stim settings set disk.minFreeGb 60 --scope machine\`. The
  memory rules are fixed; \`guide settings\` lists the removed settings.
  \`stim doctor\` prints the current level and a finding while it is above
  normal.`,
    },
    options: {
      summary: 'common runs, every flag, slots, simulator model, runtime, system image, Android variants',
      body: () => `COMMON RUNS
    stim ios --slot phone                         another iPhone simulator
    stim ios --slot tablet --device-type "iPad Pro 13-inch (M5)"
    stim ios --slot hardware --device <udid>      a connected iPhone
    stim android --slot second-phone
    stim ios --device-type "iPad Pro 13-inch (M5)" --runtime 26.5
    stim android --device-profile pixel_tablet
    stim android --variant productionDebug        one product flavor
    stim logs --slot tablet --source device
    stim stop --slot tablet

THE OPTION SURFACE
  start           --json --wait <seconds> --remote --reset-cache
  ios             --remote-build <local|auto|remote|remote-only|name> --slot <name> --json --plan --no-metro-check --no-build-cache --scheme <name> --configuration <name> --device-type <name> --runtime <version> --install-runtime --simulator-app <xcode|siniulator|stim-desktop|none> --device [udid] --wait <seconds> --no-wait --remote <eas|proxy|local|auto|remote|remote-only|machine>
  android         --remote-build <local|auto|remote|remote-only|name> --slot <name> --json --plan --no-metro-check --no-build-cache --variant <name> --system-image <id> --device-profile <id> --device [serial] --wait <seconds> --no-wait --remote <proxy|eas|local|auto|remote|remote-only|machine>

  reload          [ios|android] --json
  device          lock <ios|android> [id] --slot <name> --for <duration> --wait <seconds> --json;
                  unlock [ios|android] --slot <name> --json
  logs            --slot <name> --source --level --since --grep --tail --follow --errors --json
  stop            --slot <name> --json
  status          --json --watch  (already machine-wide)
  stats           --json          (this project and machine-wide)
  test            --wait <seconds> --no-wait [-- <command...>]
  settings        --json; get <key> --scope <layer> --json;
                  set <key> <value> --scope <layer> --json; unset <key> --scope <layer> --json
  doctor          --json --fix --platform <ios|android>
                                  (--platform keeps shared checks and filters native findings)
  gc              --dry-run --pressure <normal|high|critical> --json
  worktree add     -b <branch> --refresh <path> [<commit-ish>]
  worktree warm    --refresh; remove [path] --force

  ios/android --wait bounds owned-device slot waits (without it, up to 90
  minutes while the devices ahead are listed), or physical leases with
  --device (default 60s). Remote targets do not join this local slot queue.
  --no-wait refuses a full/queued owned slot at once; its existing physical
  lease bypass is unchanged.

  The surface is deliberately small. Project-specific knowledge (release
  builds, variants, device targets) belongs in a script the repo owns, not in
  a new flag.

  Each command's --help lists these flags. The rest of this section covers
  rules --help cannot: slots, the device selectors and Android variants.
  Worktree add and warm, including the warm lock line: stim guide lifecycle
  worktrees.

EXPERIMENTAL ANDROID APKSIM
  Apple Silicon macOS, Android CLI 1.1.17205650+ on PATH. Initialize
  the APKSim pack first. Stim never accepts terms.

    stim settings set android.runtime apksim --scope workspace
    stim android
    stim logs --source device
    stim stop

  API 37, arm64, default slot, one app. No Play Services or JNA (UniFFI).
  Local even with android.remote or remote.build on auto.
  Windowed mode crashes more. For headless 720x1600 at 280 dpi set
  androidEmulatorApp=stim-desktop. Desktop, phones and shares support one
  finger, Back, text, keys and rotation. No Home, Recents, Power, clipboard
  or multitouch. Back at root exits. Stim retries pre-resume SIGSEGV
  across launches (4x headless, 2x windowed). Removal, gc and package
  ID changes wipe data. Stops keep it.

  stim reload android uses Metro and may crash APKSim after ~40s.
  After an exit, crash or idle stop: stim revive. Controls: stim guide
  lifecycle tools. Attach: stim guide agent.

DEVICE SLOTS
  --slot <name> on ios or android keeps any number of simulators, emulators
  or physical devices in the same workspace. A name is a reusable identity, not a
  model: two slots can request identical models. A slot has one target per
  platform; omitting the flag selects default and keeps the workspace's
  existing assignment. Names use 1-64 letters, digits, underscores or
  hyphens, starting with a letter or digit; reserved object-property names
  and web are refused. Named slots support local devices and hosted iOS
  simulators; eas/proxy sessions use the default slot.

  All slots share this workspace's Metro server and build cache. Native CLI
  runs serialize workspace mutations; a waiting run can wait up to 30 minutes
  and prints what it waits for. status reports named devices under slots and
  counts their memory. Device caps count every slot, and recycling uses one
  model/runtime-matched pool per platform with oldest-first eviction.

  stop --slot shuts down that slot's owned devices and releases its leases,
  retaining Metro and sibling slots. It interrupts a build only for its own
  slot or when it stops the workspace's only device (see STOP DURING A
  BUILD); a slot whose first build is still running counts as recorded.
  stop --slot default targets only the workspace's default device, the one
  ios/android address with no --slot and status shows with no [slot] label;
  it never touches a remote session. stop --slot web closes only the owned
  Chrome from stim web. A slot the workspace has not recorded is refused with
  STIM_BAD_ARG and the list of its slots; nothing is stopped. Plain stop
  handles the whole workspace.

  With slots side by side, a Debug launch counts a Metro bundle delivery as
  proof only when it is attributable to that launch's device. On macOS, Metro
  records which simulator process requested an iOS bundle (through lsof), so
  each simulator slot proves its own launch. Any other delivery (Android, a
  physical iPhone, or a request lsof could not resolve) proves the launch
  only while no other slot of the same platform is running: a booted owned
  device, a log collector or a device lease, all three ended by stop --slot.
  Otherwise the launch reports unverified with "not provably to this
  device": check the reported device directly. Release verification still
  checks its process. reload ios/android addresses matching Metro peers
  across slots; it is not a single-slot reload.

DEVICE MODEL, RUNTIME AND SYSTEM IMAGE
  ios --device-type <name> and --runtime <version> choose the model and iOS
  version of the simulator this workspace owns, so a ticket that says
  "happens on iPad on iOS 26.5" is reproduced without writing .stim.json.
  android --system-image <id> takes the sdkmanager package id
  ("system-images;android-36;google_apis;arm64-v8a"), and --device-profile
  <id> the hardware profile as \`avdmanager list device -c\` spells it
  ("pixel_tablet", "pixel_fold"). Each overrides its setting (ios.deviceType,
  ios.runtime, android.systemImage, android.deviceProfile) for that one run,
  as --configuration overrides ios.configuration. The --json payload reports
  what the device actually uses: deviceType and runtime on iOS, systemImage
  and deviceProfile on Android, settings-driven runs included.

  A name that is not INSTALLED here, or a blank value, refuses with
  STIM_BAD_ARG before anything is created and lists the installed names. For
  --device-type that means the models an installed runtime can create (not
  everything \`xcrun simctl list devicetypes\` prints), narrowed to the one
  runtime when --runtime also resolved, which catches a pair like
  \`--device-type "iPhone 8" --runtime 26.5\`. --runtime takes a version
  (\`26.5\`) or a full name (\`iOS 26.5\`), exactly. The exception is an
  Android system image for this machine's ABI while android.installImages is
  auto (the default): \`stim android\` installs it with sdkmanager, printing an
  \`image\` line, as it does
  system-images;android-36;google_apis;<host ABI> when no image is installed
  at all (license, disk and locking rules: \`stim guide settings\`). \`stim
  doctor\` reports a missing image as a note (android-system-image), and
  \`stim doctor --fix --platform android\` installs it right away.

  These flags describe a device that does not exist yet. When this workspace
  ALREADY owns a simulator and --device-type names a different model, or
  --runtime a different iOS version, Stim refuses rather than booting the
  wrong one: give the new device its own --slot, or reap the current one with
  \`stim worktree remove\` (or \`stim gc\`) and run \`stim ios\` again.
  --device-profile refuses the same way for an AVD of another profile. An
  explicit --system-image that names another image than this workspace's AVD
  refuses too, unless that AVD never finished a boot (for example one made
  from an image its profile cannot boot): Stim then deletes it through
  owned-device teardown and creates the requested one. The ios.runtime and android.systemImage settings apply at
  creation only. --device-profile pixel_fold or resizable on an image without
  foldable support (SupportPixelFold in its advancedFeatures.ini) refuses
  with STIM_BAD_ARG before anything is created and names an installed image
  that has it.

  On an eas/proxy run (--remote, ios.remote or android.remote), --runtime,
  --system-image and --device-profile refuse with STIM_BAD_ARG, because the
  backend picks them. The ios.deviceType, ios.runtime, android.systemImage
  and android.deviceProfile settings do not refuse there; the run ignores
  them, even on eas, which honors only the --device-type flag. Proxy also
  refuses --device-type; eas passes it to \`eas simulator:start --device\`,
  unchecked against local runtimes, and refuses with STIM_BAD_ARG when
  eas-cli is older than 22.2.0. A recorded EAS session still running another
  model refuses with STIM_REMOTE_DEVICE_MISMATCH; one that ended is replaced
  on the requested model. A named hosting Mac honors the selectors with its
  own installed choices; an unavailable choice is STIM_HOSTING_REFUSED (see
  hosted-ios and hosted-android).

  \`stim ios --runtime 26.5 --install-runtime --remote local\` installs that
  missing iOS runtime with Xcode, then continues the run; use
  \`--remote <mac>\` for a named approved hosting Mac, including from Linux.
  ios.autoInstallRuntime (default false) opts in for an explicit ios.runtime
  or --runtime. It needs an exact major.minor[.patch] version, about 8-10 GB
  of download and at least 20 GB free on the simulator volume. Installs are
  serialized per Stim home and take a build slot; status shows the install
  phase. Automatic placement, eas/proxy and physical-device runs do not
  install runtimes: choose --remote local or one named Mac first. Without
  opt-in a missing runtime still refuses, and Xcode's error is kept for an
  unavailable version (Xcode Settings > Components lists them). Installed
  versions appear in stim doctor and \`xcrun simctl list runtimes\`.
  Runtimes are shared Xcode components, not Stim-owned devices: Stim never
  prunes them; remove them in Xcode Settings > Components once no workspace
  needs them.

ANDROID VARIANTS
  \`android --variant productionDebug\` runs \`assembleProductionDebug\`,
  installs the APK from apk/production/debug/ and keys the build cache on the
  variant. It overrides the android.variant setting; with neither, the plain
  \`assembleDebug\` flow is unchanged. The --json payload's \`variant\` reports
  what was built (null for the default). When neither is set and
  android/app/build.gradle declares more than one product flavor, \`android\`
  refuses BEFORE Gradle runs and names the debug variants to choose from,
  because \`assembleDebug\` would build every flavor. That parse is
  best-effort: flavors from a variable, a loop or an applied script are not
  detected, and such a project builds as before.`,
    },
    worktrees: {
      summary: 'worktree add and warm: cloning, --refresh, the lock, what it copies',
      body: () => `WORKTREE ADD AND WARM
  \`stim worktree add [-b <branch>] <path> [<commit-ish>]\` runs
  \`git worktree add\` with those arguments from the current directory, then
  the warm, and prints which way it created the worktree. Where it can, it
  clones the source checkout instead of checking files out: with the new
  path on the source checkout's volume, a file system that clones (APFS on
  macOS, btrfs or XFS on Linux), no file there marked assume-unchanged or
  skip-worktree, and no core.autocrlf=true, core.eol=crlf,
  core.symlinks=false or attr.tree.
  Git registers the worktree without a checkout, one clone
  pass brings the tracked and the ignored files, and git rewrites only the
  tracked files that differ from the commit, so the worktree shares its disk
  blocks with the source checkout until a file changes. The source checkout's
  uncommitted edits, staged changes and untracked files do not come along,
  submodule folders are empty as git leaves them, and \`post-checkout\` runs
  last; a failing hook exits 1 and leaves the worktree.
  Anywhere else, or when cloning fails, git creates the worktree and the warm
  copies into it, and the line that says so gives the reason: unsupported
  (ext4 and other file systems that cannot clone), cross-device (another
  volume), or failed with the errno name. On Windows git always creates the
  worktree, because git would write through the junctions a clone keeps, and
  the warm clones the ignored folders on ReFS or a Dev Drive; a failed clone
  first removes the worktree and the branch it
  made. Either way the tracked files are what git writes, in bytes, modes,
  names and extended attributes; a file git converts is written by git. The
  worktree's ignored files are
  the ones a warm carries, so the warm rules below apply. An interrupt during
  the clone removes the half-made worktree.

  In a Cargo workspace whose source checkout holds no debug build, add also
  clones \`target/debug\` from the linked worktree on the same volume that
  built last, and a \`carry\` line names it. It skips a worktree that is
  building. Registry and git dependencies stay built; Cargo compiles workspace
  members and path dependencies again. \`worktree.exclude\` or
  \`.worktreeexclude\` with \`target\` turns it off.

  \`--refresh\` first refreshes the source checkout as \`warm --refresh\`
  does (below), with the same refusals; a refusal creates no worktree. With
  no commit-ish, git runs from the source checkout, so the worktree starts at
  the refreshed source HEAD even when invoked from another worktree.

  \`stim worktree warm\` takes one flag, \`--refresh\`. Run it anywhere inside
  the current linked worktree to copy missing ignored entries from its source
  checkout that this worktree's branch ignores. Both roots must be registered
  worktrees of the same Git repository; the source checkout must be available.
  Running it in the source checkout refuses.

  Warm registers the app it prepares, so \`stim status\` lists the workspace
  with phase "warming" while it runs and "ready" once it succeeds, until the
  first start, ios, android, web, reload or logs there or for 2 hours
  (\`guide facts status\`). In a monorepo worktree root, that app is the one
  the source checkout has registered.

  \`stim doctor\` reports the source checkout's fitness as a seed -- how far
  behind its upstream it is, uncommitted tracked changes, an interrupted rebase
  or merge, a detached HEAD, a diverged branch, a branch that is not the
  default one -- only once the repository has at least one linked worktree. A
  single-checkout session is never told that its own branch is a problem.

  \`--refresh\` WRITES TO THE SOURCE CHECKOUT before the copy, which is why it
  is opt-in: it checks the upstream, fetches changes when needed, and fast-forwards
  whatever branch is checked out there to its \`@{upstream}\`, and installs
  what the new commits moved. It refuses a
  source checkout it cannot move -- uncommitted changes to tracked files or a
  rebase or merge in progress (STIM_MAIN_DIRTY), a detached HEAD
  (STIM_MAIN_DETACHED), or a branch that is both ahead and behind
  (STIM_MAIN_DIVERGED) -- and each refusal names the git line that clears it.
  Dirty main: commit there or run plain warm.
  Untracked files are not a reason to refuse. A branch with no upstream is
  left where it is. A fetch that fails is a fact, not a refusal: the run
  continues on the local state. It never switches branches, never merges, and
  never resets; fast-forwarding a feature branch is safe, so it only WARNS
  that the copy will carry that branch's dependencies. The default branch it
  compares against is \`worktree.defaultBranch\` in the repository-root
  .stim.json, else \`git symbolic-ref --short refs/remotes/origin/HEAD\`;
  when neither answers it says so and makes no warning.

  The app is the one warm prepares: the app the command was invoked from, or,
  from a monorepo root, the one app registered in the source checkout or in
  the worktree. With no such app, a refresh from the root updates only the
  repository root and says so on stderr.
  Dependencies install where the repository root's lockfile is and, when the
  app has its own lockfile (a nested package outside the root workspaces),
  there too; a root that has neither installed dependencies nor an install
  record is left alone when the app has its own lockfile. Each installs when
  its lockfile moved, when its patches/ directory moved (npm projects only),
  when nothing is installed, or when npm reports a tree that differs from the
  one it reported after the last completed install. An npm project whose
  npm config sets ignore-scripts gets no postinstall from \`npm ci\`, so when its
  package.json defines one the refresh runs \`npm run postinstall\` next
  (patch-package, usually); dependencies' own install scripts stay blocked.
  Pods run for that app, and only that app, when its ios/Podfile.lock moved or
  ios/Pods/Manifest.lock does not match it. Each completed or skipped deps and
  pods step names its source directory and reason. A failed install or
  postinstall refuses with STIM_DEPS_FAILED and nothing is copied.

  An install that did not finish is remembered, and a PLAIN warm reads that
  before it copies. The refresh records the completed install of the lockfile it
  read under ~/.stim/warm-installs; a plain warm reads that record after it
  takes its claim, and refuses with STIM_DEPS_INCOMPLETE, copying nothing, when
  the unfinished install is of the lockfile as it stands NOW -- otherwise the
  copy carries a partial node_modules and exits 0, and only the refresh's own
  terminal ever said the install failed. A record of a different lockfile does
  not block a copy, and a repository with no record copies exactly as it did
  before the record existed. The remedy is \`--refresh\`, which reinstalls rather
  than skipping on the same record, so a refresh killed mid-install -- which
  writes no failure anywhere -- is recovered the same way a failed one is.

  One lock per repository serialises this, whether or not you pass the flag:
  \`--refresh\` first checks under a shared claim. It uses \`git ls-remote\`
  to compare the upstream's advertised commit with the local tracking ref without
  updating Git refs or FETCH_HEAD. When the checkout, dependencies and Pods are
  current, it keeps that shared claim through the copy, overlapping other copies.
  A changed or unconfirmed upstream, fast-forward, dependency install or Pods
  install requires an exclusive claim. It releases shared before waiting for
  exclusive, then checks the checkout again before fetching or writing. Every
  copy holds shared, so no copy reads a node_modules a refresh is rewriting.
  Each copy also holds an exclusive claim on its target, so concurrent warms
  into the same linked worktree wait instead of racing destination checks.
  The lock is keyed on the repository root, so
  two apps of one monorepo share it. It is the same ownership claim the build
  locks take: the holder's process IDENTITY decides, so a holder that dies frees
  it, a recycled pid cannot keep it, and a refresh whose install runs in a
  spawned process group holds it while that group lives. A wait prints the
  holder every 30s and gives up with STIM_LOCK_TIMEOUT; a claim Stim cannot
  resolve refuses with STIM_CLAIM_REFUSED and names the removal rather than
  waiting on it or removing it.
  Both plain warm and --refresh refuse before copying when no claim can be
  recorded. Missing process identity, denied write access and read-only storage
  report STIM_CLAIM_UNAVAILABLE with recovery instructions. Restore access to the
  same claim store before retrying; choosing a different STIM_HOME would hide
  concurrent warm operations. A non-directory claim path reports
  STIM_CLAIM_REFUSED and names the blocking file with a move-aside command that
  preserves its contents. Sub-second waits omit the elapsed-time suffix.

  Wait for warm to exit successfully (exit code 0) before running start,
  ios, android, or a dependency install in that worktree. If a shell tool
  yields a running session or job ID, poll or wait for completion; empty
  stdout or a returned job ID does not mean the copy has finished. Concurrent
  writes to the destination are unsafe: existing entries are checked before
  copying, not during it. Do not edit files, run another warm, or start any
  other writer in that worktree until warm finishes. Concurrent files can be
  overwritten or removed.

  Warm copies installed dependencies, Pods, native output, and other ignored
  paths eligible under the source checkout's Git ignore rules, including .env
  and local configuration. The source's nonempty .worktreeexclude replaces its
  resolved worktree.exclude setting. Nested registered worktrees and ignored
  entries named .DS_Store, .DerivedData, .idea, .jj or .pnpm-store are not
  copied, and neither are android/build/generated/autolinking and .expo/types.
  Warm never walks a copied directory, so a .DS_Store or .idea inside a copied
  directory stays. Warm deletes only these paths from the copy: .pnpm-store in
  a copied node_modules (pnpm refills it from the network or its global
  store), the autolinking directory under a copied android, android/build or
  android/build/generated (Gradle regenerates it for the destination checkout
  on its next build), types in a copied .expo (Expo Router's typed routes,
  possibly generated from the source's older routes; Expo regenerates them on
  the destination's first expo start), and the
  expo-modules-jsi/apple/.DerivedData Xcode build state, directly under
  node_modules or in the pnpm virtual store. An ignored directory that Git
  reports above those names (for example an app directory with no tracked
  files) is copied as is. Warm renames those deleted paths into
  $STIM_HOME/trash and a detached, low-priority rm deletes them after warm
  returns (through the programmatic API, before the call resolves); when the
  rename is not possible (Windows, $STIM_HOME on another volume), warm deletes
  them before it returns. Warm also skips paths overlapping a nested
  destination worktree or below a symlink ancestor. Tracked .idea settings
  come from Git and stay untouched by warm.

  A carried ios/Pods still names the source checkout's path in its generated
  files and in the checksum of a podspec that embeds that path (the
  precompiled ExpoModulesCore). When ios/Podfile.lock and the carried
  ios/Pods/Manifest.lock differ only by those checksums, warm rewrites the
  source path to the worktree's path in Pods/Target Support Files,
  Pods.xcodeproj, Local Podspecs and absolute symlinks, then makes
  Manifest.lock equal Podfile.lock, so the first \`stim ios\` skips
  \`pod install\`. Any other difference, a missing podspec, or a podspec
  that does not embed the source path, any other file in Pods that names
  the source path, or carried node_modules that do not match the worktree's
  lockfile leaves Pods as copied, and \`pod install\` runs. Warm does not edit Podfile.lock.

  When the two locks already match but the copied Pods still name the source
  path, warm applies the same rewrite and scan so builds do not read the
  source checkout's files (entitlements, Podfile.properties.json). If it
  cannot (stale node_modules, a leftover path, an error), warm deletes
  ios/Pods/Manifest.lock so \`stim ios\` runs \`pod install\`.

  In an Expo project whose ios/ or android/ Git ignores, warm copies that
  directory only when the source's last Stim prebuild of it ran on the app's
  current native fingerprint, and records the same prebuild in the worktree.
  Otherwise it leaves the directory out and prints
  "carry       left out <app>/<platform>: <reason>"; the first
  \`stim <platform>\` there generates it fresh. A directory generated outside
  Stim has no record and is left out. To make it eligible, run
  \`stim <platform>\` in the source checkout, which regenerates it clean and
  records it.

  Other generated state stays eligible: .gradle, .cxx, *.tsbuildinfo, build
  directories, and embedded JavaScript need project-specific decisions about
  regeneration. Native intermediates can record the source checkout's paths;
  warm does not relocate them. Excluding the whole .expo directory can drop
  generated TypeScript inputs.

  To choose exclusions, run this in the source checkout's repository root:

    git ls-files --others --ignored --exclude-standard --directory --no-empty-directory

  Patterns match those entries with the trailing / removed. They do not prune
  children of a whole ignored directory: if Git lists android/app/src/main/assets/,
  excluding its bundle.jsbundle child has no effect. Exclude the assets entry
  only when the project regenerates everything inside it.

  Warm copies directly into the destination, without intermediate staging.
  Keep the source checkout and the linked worktree on the same volume to
  retain copy-on-write cloning where supported. Warm clones each entry with
  the prebuilt cow-clone binary, which needs no compiler: on APFS an ignored
  directory such as node_modules or ios/Pods is one clonefile call, so a large
  one takes seconds; on btrfs, XFS, ReFS and a Dev Drive it is cloned file by
  file. On any other file system, or across volumes, warm copies, with cp -R
  or, on Windows, Node's copy. On Windows a link that pointed into the source
  checkout points into the worktree after a clone or a copy. Cross-volume
  copies require
  full file data; doctor reports that cost. STIM_TMPDIR and machine tempDir do
  not affect warming.

  Existing entries, including dangling symlinks, stay untouched. An existing
  ignored directory such as node_modules is skipped WHOLE; missing children are not
  filled in. Warm does not copy tracked changes, switch branches, or build,
  and it installs dependencies only under \`--refresh\`, in the source checkout. stdout stays empty; stderr reports copied, kept,
  and failed entry counts. A copy failure exits 1 and reports incomplete;
  completed entries remain. After its child drains, warm removes its own
  failed partial entry so a retry can copy it again. Unverifiable child cleanup
  leaves that entry and its ownership claims in place with recovery instructions.
  A completed copy is not proof that dependencies match this branch. Follow
  any lockfile remedies before building, and install missing dependencies
  with the project's package manager when the source has none to copy.`,
    },
    devices: {
      summary:
        'ios --device and android --device on a phone: what the run skips, signing, the LAN wiring, the collector',
      body: () => `  \`android --device [serial]\` installs and launches on a physical device
  connected to this machine instead of this workspace's owned emulator. With
  no serial it takes the first device it can lease (\`guide lifecycle lease\`).
  It ignores android.remote and cannot be combined with --remote other than
  --remote local.

  A \`--device\` run LEASES the device from just after the build until it
  exits, so a second workspace cannot install over it mid-run
  (\`guide lifecycle lease\`).

  The build, the fingerprint, the build cache and the Metro port gate are
  unchanged. What is skipped is everything that manages an owned device:
  no capacity check, no AVD creation, no boot wait, and no owned-device
  registry entry. A debug app uses localhost:<port> through adb reverse.
  Stim never creates, boots, shuts down, or deletes hardware.

  \`ios --device [udid]\` selects a connected iPhone, the same way
  \`android --device\` selects a connected phone: with no UDID it takes the
  first device it can lease (\`guide lifecycle lease\`), and an iPhone
  that is unpaired or has Developer Mode off is refused with the fix. It
  ignores ios.remote, cannot be combined with --remote other than --remote
  local, and never creates, boots, or deletes
  hardware -- there is no capacity check, no simulator creation, no boot wait,
  and no owned-device registry entry. Like
  \`android --device\`, it leases the phone for the run
  (\`guide lifecycle lease\`).

  AN IPHONE PAIRED OVER WI-FI is a device too: devicectl reports its
  transportType as localNetwork. Only a physical iPhone or iPad counts
  (devicectl platform iOS, reality physical); an Apple TV, a Vision Pro, a
  simulator, or a paired phone devicectl reports unavailable is never picked.
  A UDID that names a Wi-Fi phone is accepted. With no UDID, a healthy
  cabled iPhone always wins, and a busy one is waited for; a Wi-Fi one is
  taken only when no cabled one is paired with Developer Mode on, and a busy
  refusal names any free Wi-Fi phone so \`--device <udid>\` can take it.
  The transport is read again just before the install, so a cable pulled
  during the build still gets Wi-Fi treatment, and the run prints one
  \`device\` line saying the install and launch go over Wi-Fi. Over Wi-Fi
  each devicectl install step may take 15 minutes instead of 5 and the launch
  120 seconds instead of 45; the lease is raised before each step, including
  the uninstall and reinstall of a signer conflict. A Wi-Fi install or launch
  that times out or loses the phone fails with STIM_DEVICE_WIRELESS_FAILED,
  and the remedy is the cable. Metro is unaffected: a Debug app reaches it
  over the LAN either way.

  WATCHING A LEASED ANDROID PHONE: while this workspace holds the phone's
  lease, stim-server can stream its screen to paired clients that ask for the
  physical device, and let one with control tap and type on it. stim-server
  pushes the scrcpy server to /data/local/tmp for the stream and deletes it
  when the stream stops; it installs nothing and changes no setting. Control
  ends when the lease is released or expires, and stim-server never takes a
  phone's lease itself.

  \`stop\` releases this workspace's leases and stops its log collectors.
  On a physical iPhone that also closes the app, because its collector owns
  the devicectl launch session. \`gc\` and the daily maintenance sweep remove expired lease files;
  neither command shuts down the phone or uninstalls the app.

  WATCHING THE PHONE: while this workspace holds the lease, stim-server
  streams a USB-cabled iPhone's screen to the phone app, view only; Stim
  sends a physical iPhone no input. The lease ends with the run, so
  \`device lock ios <udid>\` keeps it watchable between runs. A Wi-Fi phone
  has no stream, and a locked phone shows its last frame until unlocked.

  A device build is LOCAL-TIER ONLY. Its cache key is
  \`<fingerprint>-<configuration>-device\`, so a device app can never collide
  with the simulator one, and neither the build-cache provider nor the Expo
  remote cache is read or written on a \`--device\` run: every entry they hold
  is keyed for the simulator, so consulting them would either install a
  simulator slice on a phone or publish an iphoneos app under a key simulator
  builds resolve.

  THE BUILD is the \`iphoneos\` slice for the selected phone -- \`-destination
  id=<udid>\`, the project's own signing settings, no signing flags on the argv.
  It is installed with \`devicectl device install app\` and launched with
  \`devicectl device process launch\`. Every device install is SIGNED, Debug
  included, so the signing gate runs before it: the app's own
  embedded.mobileprovision must be unexpired and must name this phone, and when
  Stim modifies the bundle the identity that profile names must be in this
  machine's keychain. A gate refusal on
  a CACHED app falls back to a full build; on a freshly built one it exits on
  its own code, because building again would produce the same app.

  PROVISIONING A NEW PHONE is a separate, explicit step, never part of a
  build: \`stim device provision ios [udid]\` finds the Xcode project the way
  \`ios\` does (ios/ for React Native and Expo, the app's own .xcodeproj or
  .xcworkspace for a native app), reads every target of the scheme that is
  signed with a profile, on any platform (\`--scheme\`, \`--configuration\`,
  or ios.scheme / ios.configuration), prints the team, the phone and each
  bundle id whose Development profile it would create or refresh, and asks
  [y/N]; Ctrl+C or end of input is no, and \`--yes\` replaces the prompt
  without a terminal. It then runs xcodebuild -allowProvisioningUpdates
  -allowProvisioningDeviceRegistration for that phone in a throwaway
  DerivedData and stops it at the first build task, which xcodebuild starts
  only once planning has resolved signing, before compilation. A native app
  with Swift packages uses the packages \`ios\` already resolved, with
  automatic package resolution off, and refuses until \`stim ios\` has
  resolved them. That stop and a Ctrl+C send xcodebuild
  SIGINT, then SIGTERM after 10s and SIGKILL 5s later; a SIGTERM sent to Stim,
  and the 15-minute timeout, send SIGTERM, then SIGKILL after 5s. A second
  signal kills xcodebuild before Stim exits. The DerivedData is always
  removed. It authenticates with the Xcode account, or with
  the App Store Connect API key in ios.appStoreConnectKeyPath,
  ios.appStoreConnectKeyId and ios.appStoreConnectIssuerId (or
  STIM_ASC_KEY_PATH, STIM_ASC_KEY_ID, STIM_ASC_ISSUER_ID, each overriding its
  own setting); it never reads the key and never prints its path. It reports
  the installed profile and any new keychain identity, and on a failure or
  interrupt it still reports what had already changed. It changes the team's
  developer account: agents run it only on the user's explicit go-ahead.

  DEBUG REACHES METRO OVER THE LAN, because a phone shares no loopback with
  the host and USB carries no reverse forward. Stim picks a non-internal IPv4
  address (en0 first, RN's own order from react-native-xcode.sh), gates it as
  this workspace's Metro, and then wires the app to it: an expo-dev-client app
  through the deep link, passed to devicectl as \`--payload-url\` and followed
  by \`-- -EXDevMenuShowsAtLaunch 0 -EXDevMenuShowFloatingActionButton 0\`,
  the same launch arguments Stim's own \`simctl launch --initialUrl\` carries on
  a simulator, and a bare app by writing \`<addr>:<port>\` into the app bundle's
  ip.txt --
  RCTBundleURLProvider's own mechanism, which honours a colon-bearing value
  verbatim and never consults the compiled RCT_METRO_PORT. Stim never sets
  that define: it would put the reserved port into a compiled input and fork
  the device cache per workspace.
  ip.txt is a sealed resource, so Stim writes it on a COPY of the artifact and
  re-seals that copy with \`codesign\`. THE ORDER IS STORE, THEN COPY, THEN
  MUTATE: the cache entry stays the pristine, shareable artifact, and the
  per-run address lives only in the copy that is installed and then deleted.

  A React Native or Expo RELEASE device run builds fresh every time for now. A cached Release app
  carries its BUILDER's JS, and the device JS swap (which has to re-seal what
  it injects) lands with phase 6 of appandflow/stim#178, so the cache hit is
  refused rather than installed with someone else's JavaScript.

  THE DEVICE LOG COLLECTOR IS THE LAUNCH. \`devicectl\` connects an app's
  streams only when it is the process that starts the app, so the collector
  runs \`devicectl device process launch --console --terminate-existing\`
  itself rather than attaching after the fact the way the simulator collector
  does. The run then reads the app's pid from the phone's own process list
  (\`devicectl device info processes\`), because \`--console\` blocks until
  the app exits and its \`--json-output\` is written only then. That device pid
  is also what proves a RELEASE launch: a device pid means nothing to the host,
  so nothing on the host is ever signalled with it. Otherwise the collector is
  the same process as every other collector -- one per platform per workspace,
  titled with its --root, killed and replaced on the next \`ios\` run whose pid
  still proves it is this workspace's, and reaped by \`stop\`. One difference in
  the ordering: a device run stops the PREVIOUS collector before it installs,
  not while starting its own, because an upgrade install terminates the running
  app -- which would end that collector's devicectl non-zero and record a
  failure for a normal reinstall. Unplugging the phone ends devicectl, which
  ends the collector: it removes its own registration and exits. A separately
  held \`device lock\` lease survives collector exit until released or expired;
  \`gc\` can remove its expired lease file. Whether it closes with collector_stopped or
  collector_failed follows devicectl's exit code, which no one has watched a
  cable-pull produce yet. See \`guide logs\` for what the device stream can
  and cannot carry, and appandflow/stim#179.

  THE APP RUNS FOR AS LONG AS THE COLLECTOR DOES. Because the collector is the
  launch, the app is attached to it: \`stop\` (and any other end of that
  collector -- a crash, the host sleeping, the cable coming out) closes the app
  on the phone. It stays INSTALLED. Collector exit removes the collector's
  registration, not a separately held device lease; \`stop\` also releases
  this workspace's leases. See \`guide cleanup collector\`.

  THERE IS NO INSTALL SKIP ON A PHONE. The simulator path skips the install
  when the device already holds the same bundle byte for byte, which it proves
  by hashing the installed container; there is no cheap equivalent through
  devicectl, so a device run always installs. It is an upgrade install: the
  app's data, and the Local Network permission the phone granted it, survive.`,
    },
    lease: {
      summary: 'run-scoped leases, --wait and --no-wait, device lock and unlock, which phone an id-less --device picks',
      body: () => `THE DEVICE LEASE ON A \`--device\` RUN
  A physical device is shared, so a \`--device\` run takes a lease on it. The
  lease step sits AFTER the build (a build touches no device) and before the
  install, and the run releases what it took when the command exits: on
  success, on a failure, on an exception, and on a Ctrl-C or a SIGTERM, which
  it catches to give the device back before exiting 130/143. Only SIGKILL
  escapes that, and then the lease expires on its own. Before each device step
  -- install, launch, the log collector, verification -- the run raises the
  expiry to now plus the larger of 60 seconds and that step's own upper bound,
  because a child process is synchronous and no timer can tick during an
  install. A run killed with SIGKILL therefore leaves the device leased for at
  most the current step's bound, never less than 60 seconds.

  If nobody holds the device, the run takes a lease of its own and gives it
  back at exit. If another workspace holds it, the run WAITS: \`--wait
  <seconds>\` (default 60) polls every 2 seconds, prints a waiting line to
  stderr at once and then every 30 seconds with the holder, the device and the
  holder's expiry, and refuses with STIM_DEVICE_BUSY when it runs out. It
  keeps waiting past the holder's own expiry, because the holder can release
  early. \`--wait 0\` refuses at once. \`--no-wait\` changes only that case: the
  run proceeds with NO lease and prints one warning naming the holder and its
  expiry, plus what the install costs: the same app id means it TERMINATES the
  holder's running app, a different one means the launch only backgrounds it,
  and when Stim cannot read the holder's app id it says so rather than
  guessing. A free device is leased as usual under \`--no-wait\`. The two flags
  together are STIM_BAD_ARG. Without \`--device\`, they instead bound the
  FIFO owned-device slot wait (without it, up to 90 minutes while the devices
  ahead are listed); \`--no-wait\` refuses at once
  when the cap is full or another run is queued. See \`guide lifecycle concurrency\`.

  A successful \`--device\` run reports \`lease: { kind, expiresAt }\` in its
  \`--json\`; a run that proceeded without one, or lost one after the install,
  reports \`lease: null\`. \`stim status\` lists every lease file on the
  machine, and \`stop\` releases the ones this workspace holds.

HOLDING A DEVICE ACROSS RUNS
  A run-scoped lease dies with the command, which is not enough for a
  device-tool session: the next workspace's \`ios --device\` would install over
  the app you are driving. \`stim device lock\` grants a DECLARED lease that
  outlives the run:

    stim device lock ios --for 10m     # or: android; add a UDID/serial to name one
    stim ios --device                  # builds, installs, launches; raises the lease
    ... device-tool work on the phone ...
    stim device unlock                 # give it back; or let it expire

  \`--for\` takes a whole number of seconds or minutes, 10s to 30m, and
  defaults to 5m; anything else is STIM_BAD_ARG. \`--wait <seconds>\`
  (default 60, \`0\` refuses at once) is the same wait a run does. Both
  commands need a project and refuse outside one with STIM_NO_PROJECT, and
  \`lock\` runs the same resolver \`--device\` does, so an unpaired phone or
  one with Developer Mode off is refused with that resolver's own remedy
  before any lease is written.

  Locking a device this workspace already holds SETS the expiry to now plus
  \`--for\`, which can shorten it. Locking a different device of the same
  platform releases the first one: a workspace holds at most one lease per
  platform. Nothing else moves an expiry -- not the app running afterwards, not
  device-tool work, not \`status\`. Only \`lock\` and a run's own steps do.

  \`stim device unlock\` releases every lease this workspace holds, or only
  the platform named. Releasing nothing is not an error: it says so on stderr,
  and \`--json\` prints an empty list. It releases by holder, so it still
  works when the workspace directory was recreated and the token is gone.

  With no id, \`lock\` and a \`--device\` run pick from the POOL of connected
  devices, so two phones on one machine no longer refuse.

  An id may also name this workspace's own Stim-owned simulator (UDID) or
  running emulator (\`emulator-NNNN\`), in any slot; \`--slot\`, if given,
  must match it. Status then reports the device \`driven by stim device
  lock\`, so other agents leave it alone. A workspace holds one lease per
  platform and slot, so this refuses while the slot leases a phone.

THE POOL: WHICH DEVICE AN ID-LESS \`--device\` PICKS
  Candidates are the connected devices the resolver already accepts: on iOS,
  paired, with Developer Mode on, over a cable or Wi-Fi; on Android, every
  serial adb reports in the \`device\` state that is not an emulator, TCP
  serials included. Then, in order:

    1. the device this workspace already leases, when it is among them;
    2. otherwise the first one not leased -- or leased and EXPIRED -- in
       case-folded id order. On iOS a Wi-Fi iPhone is considered only when
       no cabled candidate is connected: a busy cabled phone is waited for,
       not skipped for a Wi-Fi one.

  Ids are sorted on, never names: adb has no name without one \`getprop\` per
  serial, and models repeat.

  A device this workspace leases that is NOT connected refuses with
  STIM_NO_DEVICE naming it, rather than quietly moving to another phone. Naming
  a different one with \`--device <id>\` refuses the same way, because a
  workspace holds at most one lease per platform: \`stim device unlock\` first.

  Candidates with none free is the wait: under \`--wait <seconds>\` the poll
  re-LISTS devices, so a phone plugged in mid-wait is picked up as well as one
  released mid-wait. When the wait runs out, STIM_DEVICE_BUSY names every
  holder and its expiry. No candidate at all is the existing STIM_NO_DEVICE,
  with the resolver's own message. \`--no-wait\` takes the first candidate
  anyway and proceeds with no lease, as it does for one named device.

  The chosen device is on the phase line and in \`--json\` (\`udid\` or
  \`serial\`, plus \`deviceName\`), so an agent can hand the same id to its
  device tool.`,
    },
    tools: {
      summary: 'Capture and control owned apps and devices. Change simulator and emulator settings.',
      body: () => `  VIEW AND CONTROL

    stim device screenshot [path]
    stim device click <x> <y> [--button left|right|middle] [--double]
    stim device type <text>
    stim device key <key> [--modifiers <list>]
    stim device scroll <x> <y> --dx <n> --dy <n>

  All five take --platform ios|android|macos|windows|web, --slot <name>
  (default: default) and --json. Choose a platform if the slot has several
  targets. Run from the app directory. Stim uses the local viewer or the
  recorded hosted session. Phones and EAS Simulator are excluded.

  APKSim uses its own control socket. Screenshot saves a PNG. Click
  sends a tap or two with --double. Scroll reports delivery even at a
  list boundary and accepts pixel deltas. Type commits Unicode to the
  focused editor. Use device location android --set to set a position.
  Permissions are always granted. No network toggle, push, clipboard,
  second app, Home, Recents, Power or free multitouch.

  Otherwise screenshot saves a JPEG (a temporary .jpg by default) and prints path,
  width, height and format. Measure x and y in those pixels from the top
  left. Capture again after resizing, rotating or switching windows.

  Click sends a left click or tap. Right and middle buttons require a
  desktop app. Scroll works on desktop and APKSim. Both scroll deltas are pixels from -1000 to 1000.
  Type sends up to 256 UTF-16 units, ASCII on simulators and emulators.
  Key takes a lowercase letter, digit, arrow (left/right/up/down), escape,
  tab, return or backspace. Separate command, shift, option and control with
  commas. Web supports screenshot, click and type only.

  SIMULATOR AND EMULATOR SETTINGS

  \`stim device location|permission|push|network\` change the workspace's own
  simulator or emulator. Each takes the platform first, like \`device lock\`,
  and \`--slot <name>\` and \`--json\`:

    stim device location <ios|android> --set <lat,lng>   # --set 45.5,-73.6
    stim device location ios --clear
    stim device permission <ios|android> <grant|revoke|reset> <service>
    stim device push ios --payload '<json with an "aps" key>'
    stim device network android <on|off>

  THE TARGET is the slot's owned, booted simulator or emulator, resolved the
  way \`reload\` resolves it: the project record says \`owned\`, the ledger
  agrees, and the serial belongs to the recorded AVD. A hosted device, an EAS
  Simulator session, a physical device (\`--device\`), a device Stim does not
  own, and a device that is not running refuse with STIM_DEVICE_TOOL_TARGET and
  run no tool. An action the platform lacks (Android \`--clear\`, iOS network,
  Android push) refuses with STIM_DEVICE_TOOL_UNSUPPORTED. A tool call that
  fails, or a device that disagrees with the change afterwards, is
  STIM_DEVICE_TOOL_FAILED. A bad value is STIM_BAD_ARG.

  \`--set\` takes latitude and longitude as ONE value so a negative latitude is
  not read as a flag. Android's \`adb emu geo fix\` takes longitude first; Stim
  swaps them. The emulator has no way to clear a location.

  \`permission\` acts on the app of the slot's last launch, else the project's
  bundle id or Android package. iOS services are simctl's own: all, calendar,
  contacts, contacts-limited, location, location-always, media-library,
  microphone, motion, photos, photos-add, reminders, siri. iOS notifications
  and camera are not simctl services. Android services are calendar, camera,
  contacts, location, microphone, motion, notifications, photos; one service is
  one or two \`pm\` permissions. A permission the app did not declare is
  listed in \`skipped\` and the call succeeds when the app declares at least one;
  an app that declares none is STIM_DEVICE_TOOL_FAILED.
  \`push\` needs the app to hold notification permission on the simulator, which
  \`simctl privacy\` cannot grant: without it simctl answers "Source is not
  authorized" and the call is STIM_DEVICE_TOOL_FAILED; open the app and accept
  its prompt.
  Android \`reset\` revokes the permission and clears its user-set flags so
  the app asks again. A grant needs one of the
  service's permissions to read back granted; a revoke or reset needs all of
  them not granted, and a reset also no USER_SET or USER_FIXED flag. Changing a
  permission can terminate the running app on both platforms.

  \`--json\` prints ONE line: { platform, slot, deviceId, deviceName, tool,
  action, ..., readBack }. \`readBack\` is read from the device after the change:
  Android permissions are { permissions: [{ name, granted }] } from
  \`dumpsys package\`, and Android network is { wifi, data } from \`settings get
  global wifi_on|mobile_data\`. \`readBack\` is null where the platform has no
  read: iOS location, permission and push, and Android location. Then the exit
  status of simctl or adb is the only confirmation; Stim never echoes the
  request as a read-back.`,
    },
    release: {
      summary: 'Release configurations and ...Release variants: Metro skipped, process-proven launch, the JS swap',
      body: () => `  A VARIANT WHOSE NAME ENDS IN "Release" IS A RELEASE BUILD (\`release\`,
  \`productionRelease\`), and that is the whole opt-in -- there is no second
  flag. It is the Android half of \`ios --configuration Release\` and behaves
  the same way: AGP's bundle task embeds the JS, so Metro is skipped ENTIRELY
  (no gate, no \`adb reverse\`, no debug_http_host, no dev-client deep link --
  a plain \`am start\` of the launcher activity), the payload says
  \`metroPort: null\`, and \`launched\` is proven by the app PROCESS being
  alive on the device rather than by a bundle fetch. Device logs are still
  collected, so \`logs --errors\` answers "does it repro in release/Hermes
  bytecode".
  EAS and proxy adapters cannot verify a release or native process launch:
  launched stays "unverified" with a notice that process verification is
  unavailable. These adapters collect no device logs or native crash reports.

  On a release CACHE HIT the cached APK carries its BUILDER's baked-in JS, so
  it is never installed as-is. Stim copies it aside, regenerates this
  workspace's bundle with the project's own tools (\`expo export:embed\` /
  \`react-native bundle\`, then the project's own hermesc when
  \`hermesEnabled\` is not false in android/gradle.properties), re-packs it
  into the copy with the JDK's jar tool (stored, not deflated -- the runtime
  mmaps it), then zipaligns and re-signs with apksigner. The keystore defaults
  to android/app/debug.keystore with the standard password; android.keystore /
  android.keystorePassword override it (see \`guide settings\`). The cache
  entry itself is never modified. The bundler runs with TMPDIR set to the
  workspace's js-swap-tmp/, which holds Metro's default cache; Stim empties it
  when an EXPO_PUBLIC_ value, EXPO_NO_DOTENV, NODE_ENV or a .env* file in the
  project root differs from the previous swap's. A metro.config.js that sets
  its own cacheStores keeps its own cache location.

  A release APK built on a remote machine (\`stim guide settings\`, remote.build)
  carries the JS of the checkout this machine synced, including gitignored
  .env.production files. That machine builds a real release signing config
  unsigned and this one zipaligns and signs it as above. It has no asset
  list, so a later cache hit does not swap it and builds again on that machine.

  Native Release bundling on Expo SDK 54-57 replaces ALL transform stores with
  a fresh build-private store and removes it when the build ends. Project
  Metro config, including an existing EXPO_OVERRIDE_METRO_CONFIG, still loads;
  native tools keep ambient TMPDIR. This prevents stale EXPO_PUBLIC_ transforms
  in CI when the native bundle task runs. SDK <=53 lacks the config override
  and is not isolated; SDK >=58 includes Expo's transform-cache fix. This does
  not fix Gradle skipping its bundle task after environment-only changes
  (https://github.com/expo/expo/pull/49839). The same isolation applies to
  non-Debug iOS configurations.

  SDK 53 projects can opt in through metro.config.js. After creating and
  merging the existing config, before exporting it:

  \`\`\`js
  const { createHash } = require('node:crypto');
  const publicEnv = Object.entries(process.env)
    .filter(([name]) => name.startsWith('EXPO_PUBLIC_'))
    .sort(([a], [b]) => a.localeCompare(b));
  const publicEnvKey = createHash('sha256')
    .update(JSON.stringify(publicEnv))
    .digest('hex');
  config.cacheVersion = \`\${config.cacheVersion ?? ''}:\${publicEnvKey}\`;
  \`\`\`

  This preserves existing cacheVersion and cacheStores and varies the key for
  effective EXPO_PUBLIC_ values. It does not make Gradle execute a skipped
  bundle task.

  AN EXPO-UPDATES APP GETS A FRESH EMBEDDED UPDATE. expo-updates launches the
  update with the newest commitTime for the binary's runtime version, and the
  embedded bundle is one of those updates. The cached artifact's embedded
  manifest (app.manifest) carries the CACHED build's id and time, so an
  update the app downloaded after that build would launch instead of the
  swapped JS. The swap gives the copy's manifest a new id and this run's time,
  exactly as a full build does, on both platforms. An update published after
  the swap can still download and launch on a later start, as it would on a
  fresh build. A manifest the swap cannot rewrite, or one inside a dynamic
  EXUpdates.framework on iOS, falls back to a full build.

  Before re-packing, THE ASSET GATE compares CONTENT HASHES of the assets
  React Native emits: what this workspace just emitted under --assets-dest
  against a manifest of what the cached build emitted, recorded as
  assets-manifest.json inside the cache entry at build time. Same producer on
  both sides, so the comparison is exact -- an added, a removed OR A REPLACED
  asset (a different image under an unchanged filename) all mean NO SWAP, and
  the run falls back to a full gradle build with a note naming an example. An
  Android drawable is not just a file in the zip -- it has a row in
  resources.arsc only AAPT can write -- so an APK cannot be made to carry an
  asset it was not built with, and Stim will not install one whose JS
  references an asset it lacks. The APK's own res/ table is never read: a
  release build shortens every resource path (AGP's
  optimizeReleaseResources), so those entries are \`res/-B.png\`, not the names
  anything emitted.

  AN ENTRY WITH NO MANIFEST NEVER SWAPS. One stored before asset tracking, or
  downloaded from an Expo build-cache provider, has nothing to compare
  against, so the run says so and builds fresh -- and that build REPLACES the
  entry, manifest included, so the next run on the same fingerprint swaps
  normally. The same replacement happens after any gate refusal or swap
  failure, which is what stops a bad entry from refusing every run forever.

  Local re-signing also
  means an APK signed by CI cannot be updated over: on
  INSTALL_FAILED_UPDATE_INCOMPATIBLE (or a version downgrade) a release run
  uninstalls the package once and retries, printing a note -- the app's data
  goes with it, which is why only release runs do this.

  Local installs only, onto an owned emulator or, with
  \`android --device\`, a connected physical device. Store signing and
  distribution stay out of scope.

  \`ios --configuration <name>\` selects the Xcode configuration --
  for React Native and Expo, \`--configuration Release\` builds a SIMULATOR
  Release app with the JS bundle embedded. It overrides the ios.configuration setting (the app-level
  default); unset, the Debug flow is unchanged. A configuration whose name contains
  "Debug" (\`Debug\`, \`Dev.Debug\`) runs the Debug flow, as React Native's bundling
  script decides. Any other configuration
  skips Metro ENTIRELY: no gate, no port wiring, no dev-client deep link (a
  plain \`simctl launch\`), and the payload says \`metroPort: null\` --
  \`launched\` is verified by the app PROCESS staying alive, not by a bundle
  fetch. The build cache keys on the configuration and this Mac's simulator
  architecture, the only one a local build compiles
  (\`<fingerprint>-release-sim-arm64\`), and because a cached Release .app
  carries its builder's baked-in JS, a cache hit regenerates THIS workspace's bundle
  (the project's own \`expo export:embed\` / \`react-native bundle\`, plus
  its own hermesc when Hermes is enabled) into a copy of the artifact,
  refreshes an expo-updates manifest as described above, re-signs it and
  installs that. Like the Android swap, it bundles with a workspace-private
  default Metro cache that is emptied when the EXPO_PUBLIC_ values,
  EXPO_NO_DOTENV, NODE_ENV or .env* files change. Any swap failure falls back to a full build
  rather than ever installing stale JS. A simulator Release build can run on
  a remote machine (stim guide settings, remote.build), which bundles the JS
  of the checkout it synced, its gitignored .env.production files included,
  in the remote machine's environment: an EXPO_PUBLIC_ variable set only in
  this shell is not applied there. A machine without Xcode cannot swap, so a
  cached Release app is built again on the remote machine instead. Device logs are still collected, so
  \`logs --errors\` answers "does it repro in release/Hermes bytecode".
  A run with no \`--device\` installs on the simulator only. \`ios --device\`
  builds the \`iphoneos\` slice for a cabled iPhone and keys its cache
  \`-device\` instead of \`-sim\`, but does not install it yet. Archives,
  \`.ipa\` export, store signing and distribution stay out of scope.`,
    },
    simslim: {
      summary: 'slim iOS simulators, profiles, and recovery from host memory pressure',
      body: () => `SLIM IOS SIMULATORS
  Stim slims every simulator it owns by default (\`ios.simslim\` is "on"):
  it disables background system services through launchd overrides, which
  cuts the memory of each simulator several times over and helps with several
  workspaces at once. Stim does this itself; nothing is installed. The
  overrides are written while the simulator is shut down, then it boots once,
  already slim. A new, stopped, or adopted simulator is slimmed as part of its
  boot. A simulator that is already running and that Stim never slimmed is
  not shut down: it keeps stock services, with a one-line note, and runs slim
  from its next shut-down boot. A running simulator Stim already slimmed whose
  overrides differ (a changed profile, or \`ios.simslim off\`) is shut down,
  rewritten and booted once on the next \`stim ios\`, under one boot slot;
  one that already matches is left alone. After the boot Stim
  reads the overrides back from the simulator.

  Features the default profile turns off: ${slimmedFeatureNames().join(', ')}.

  Categories, with what each one costs:
${SIM_SLIM_CATEGORIES.map((category) => `    ${category.id.padEnd(13)} ${category.downside}`).join('\n')}

  An app that needs a feature keeps it with a profile in .stim.json:

    { "ios": { "simslimProfile": ".simslim/dev.json" } }

  The profile is JSON with two optional lists, "except" (category ids above
  that stay fully enabled) and "keep" (individual launchd labels that stay
  enabled). Unknown fields, categories or labels are refused. For example,
  an app that uses push notifications and StoreKit:

    { "except": ["store"] }

  A project profile always applies in place of the defaults. A workspace,
  repo or committed \`ios.simslim off\` opts that app out and restores stock
  services on its simulator; \`stim settings set ios.simslim off --scope machine\` turns
  slimming off everywhere.

  When a system feature misbehaves on a slim simulator (a call that fails or
  never calls back), look for a warn record with event slim_service_denied:

    stim logs --source device --level warn --grep "slimming turned off"

  Stim writes one when the app Stim launched asks for a service of a feature
  slimming turned off, once per feature per launch, naming the service, the
  feature and the category to keep (\`stim guide logs\`). Lookups of services
  no listed feature depends on, which system frameworks make in every app,
  are recorded at debug (\`--level debug\`) without a remedy. Only the app's own
  process is watched, so a lookup by one of its extensions is not reported.

  Overrides persist across a boot only on iOS 18.5 and newer. On an older
  runtime, or when the booted simulator did not honour them, Stim prints one
  line and runs the simulator with stock services; the run does not fail.
  Hosted simulators on a named Mac are never slimmed, whatever either Mac's
  setting says. Stim writes the overrides only for a simulator it owns, in
  /private/var/tmp/com.apple.CoreSimulator.SimDevice.<udid>/disabled.plist,
  keeping every other entry in the file. Deleting an owned simulator removes
  that folder. Stim never changes an unowned or remote simulator.
  The service list comes from SimSlim (MIT license) and follows new iOS
  runtimes only when Stim updates it.

HOST MEMORY PRESSURE AND STALLED SIMULATORS
  Booted and a working screenshot do not prove that simulator processes can
  start. Stim checks a bounded process spawn before install and bounds local
  simulator launch operations. Simulator discovery waits up to 30 seconds,
  boot (including the initial boot request) up to 10 minutes, an adoption's
  privacy and keychain resets and a clean app state's keychain reset up to 3
  minutes each, and app installation up to 5 minutes. Process termination
  confirmation can take another 10 seconds; a final boot-state query can take 30
  seconds. After boot, Stim opens the owned simulator in Stim Desktop while it
  is installed, otherwise in the selected Xcode's Device Hub on Xcode 27, or
  Simulator on older Xcode. Top-level
  iosSimulatorApp in the machine config can select another viewer; see guide
  settings. Override it for one
  local run with \`stim ios --simulator-app siniulator\`,
  \`--simulator-app stim-desktop\`, or \`--simulator-app xcode\`. This also
  opens an already running owned simulator without rebooting it or saving the
  preference. The flag refuses physical and remote targets, including ios.remote.
  Opening the window is best-effort
  and takes at most 10 seconds. A timeout is not proof of an app crash or OOM.
  During boot, Stim reports elapsed time, the simulator name, last boot output,
  current pressure and the highest observed pressure roughly every 15 seconds.
  Warning or critical pressure adds recovery advice to the first report at
  that level; later reports repeat it only after the level changes.
  Failure diagnostics retain the highest pressure and unavailable sample count;
  they do not infer the cause of a timeout. Monitoring stops when boot ends.
  Monitoring and timeout handling are best-effort: synchronous CLI work can
  delay them. Diagnostics report observation gaps over 30 seconds; pressure
  during a gap is unobserved, even when the surrounding readings are normal.
  Doctor and failure diagnostics report macOS memory pressure when available;
  a failed query remains unknown. Existing swap or low free RAM alone is not
  enough to diagnose pressure.

  Doctor, and boot messages under warning or critical pressure, also name any
  process whose physical footprint is abnormal, read from macOS top (it counts
  compressed and swapped memory, which ps RSS leaves out, and reads root-owned
  daemons). Abnormal is at least a quarter of physical memory and 8 GiB, or
  2 GiB for fseventsd and Watchman, which are normally far smaller. A known
  safe-to-restart process comes with its command; Stim never runs it:
    fseventsd                      stim service install --helper (the helper
                                   restarts it; file watchers rescan once)
    Watchman                       stim gc --pressure high
    Gradle or Kotlin daemon        stim gc --pressure high
  Any other process is named with its size only; ask before quitting it.
  Boot does not wait for this read: the pressure message prints at once and the
  named processes follow on a second memory line when top finishes.
  Doctor skips this check when STIM_HOME is set: processes are machine-global.

  If pressure is elevated, free host memory before retrying. Use \`stim stop\`
  only in workspaces you own and have finished using; ask before closing other
  agents' simulators or heavy apps. Never quit Device Hub or Simulator.app to
  free memory: on Xcode 27 (confirmed on 27A266a), quitting Device Hub by
  default shuts down every booted simulator on the machine, including ones it
  never opened a window for and ones other workspaces or agents are using.
  Rebooting a simulator under the same pressure
  can repeat the stall. Consider fewer concurrent builds/devices (guide lifecycle
  concurrency) and, when a simulator runs stock (older than iOS 18.5 or opted out), a slim profile for future runs.`,
    },
  },
};

export default lifecycle;
