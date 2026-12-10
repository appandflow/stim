export default {
  summary: 'Swift Package macOS Debug apps: owned bundle, logs, local window viewing, and --remote on another Mac',
  body: () => `MACOS: SWIFT PACKAGE DEVELOPMENT PROTOTYPE

If Stim is not installed globally, replace stim with npx stim.

stim macos builds and launches the app in one command; a Swift package has no
separate build or start step. Run it from the directory that holds
Package.swift:

  stim worktree warm      # once in a new worktree
  stim macos              # SwiftPM Debug build, then launch
  stim stop               # stop this workspace's owned app

Success prints "Started <product> (pid <n>)." and an agent-device line with
AGENT_DEVICE_STATE_DIR. With --json it prints one launch record: platform,
product, launchId, build, bundleId, displayName and agentDevice.stateDir. A
failed build launches nothing; read it with stim logs --source build. Do not
build or launch the app with swift build, swift run, xcodebuild or open: they
skip the owned bundle, its logs and stim stop. When .stim.json lacks
macos.product or macos.infoPlist, stim macos refuses; set them as below.

The prototype builds one explicit executable product in Debug, creates an
isolated development app and launches it. It does not use package scripts,
Metro, simulators, Xcode projects, release builds, provisioning or store
distribution.

CONFIGURATION

  { "macos": { "product": "MyApp", "infoPlist": "Support/Info-Development.plist" } }

The plist must contain CFBundleIdentifier and CFBundleExecutable matching the
product. Use a development plist without shared URL schemes or an update feed.
Optional macos.arguments is an array of arguments passed directly to the
executable.

Stim signs a copy ad hoc under a workspace-specific identifier and sets
CFBundleDisplayName and CFBundleName on it to "<product> \u00b7 <label>", where
label is the owned-device label (worktree and app directory names, at most 24
characters). The Dock, Cmd-Tab and lsappinfo show it; the process name in System
Events stays the executable, and the project plist and window titles are
untouched. The name is displayName in the launch record and status, for hosted
and offloaded builds too.

SwiftPM resource bundles and frameworks in the build directory are copied into
the app. macos.resources maps destinations under Contents/Resources to file or
directory sources relative to the Swift Package directory; macos.assetCatalog
names an .xcassets directory compiled by fixed xcrun actool arguments:

  { "macos": { "resources": { "AppIcon.icns": "Support/AppIcon-Dev.icns" },
               "assetCatalog": "Support/Assets.xcassets" } }

Both are added before ad hoc signing. If actool does not emit Assets.car,
staging refuses; set LSMinimumSystemVersion in the plist when Xcode requires a
deployment target. Destinations are non-empty relative paths without empty, .
or .. segments, at most 1024 characters, and cannot overlap another resource,
Assets.car when a catalog is set, or a SwiftPM resource bundle. At most 256
resources are allowed. Sources must exist as regular files or directories; their
realpaths must stay inside the git repository root, or the Swift Package
directory when there is no git root, so ../ can reach other files in the
repository. A source directory cannot contain symbolic links. Custom packaging
scripts are not run and extra executables are not built.

A folder a project plugin builds for macOS (plugins setting; stim guide api),
such as a Godot game with the godot plugin on, builds with the plugin's declared
export instead: stim macos takes the .app it wrote, renames and signs it as
above and launches it with the same logs and stop. It builds here, uncached
(--remote-build remote-only or a machine refuses); --remote places the app (ON
ANOTHER MAC), where it runs without its entitlements and hardened runtime.

EACH RUN

  stim macos --json        # one launch record; progress goes to stderr
  stim macos --plan --json # validate the next build without running it
  stim status --json       # environments[].macos and build state
  stim logs --source build

Each invocation validates the settings, plist and resources, then stops the
previous owned app, rebuilds and launches. SwiftPM keeps incremental outputs in
the workspace's runtime directory under STIM_HOME. Every process running an app
bundle from that directory is the workspace's owned app, including copies opened
through LaunchServices (open, agent-device open). stim macos, stim stop, stim
worktree remove and stim gc stop all of them: SIGTERM, up to 5 s, then SIGKILL,
and success only once each has exited. The commands the app started that are
still running, and the helpers in their process groups, are stopped the same
way; a daemon in a group of its own, such as the shared adb server, is left
alone, and a process whose identity cannot be read is skipped with a warning.
When an app cannot be verified or does not exit, stop reports
STIM_MACOS_OWNER_UNVERIFIED or a failure, and removal keeps the workspace. When
a record names the app as its own supervisor (older launches) and the app has
exited while its process group remains, Stim cannot prove the group is its own
and sends no signal: inspect it with ps -A -o pid,pgid,command and stop only
verified owned members before retrying.

A local launch starts the app in the background without changing focus: it sets
STIM_BACKGROUND_LAUNCH=1 in the app's environment, which Stim Desktop honors,
including for reopen events from open -g. An app that activates itself still
takes focus. Hosted launches (--remote) do not set it. Local launches fit
concurrency.maxMacosApps and concurrency.maxDevices when set; a full cap refuses
with STIM_AT_CAPACITY before replacing the previous app. Builds stay parallel;
0 means unlimited. This prototype has no --slot or reload command.

Runtime stdout and stderr become client records and build output build records,
all with platform "macos"; unexpected app exits are error records. Stim runs the
app with NSUnbufferedIO=YES, so Swift print output arrives per line. A failed
build records its error and compiler output. stim guide facts status describes
the build progress in environments[].build and finished runs in
environments[].builds.macos.

--plan checks the Swift Package directory, macos settings, plist and resources
without building, signing, stopping or launching an app, writing workspace
state or claiming a build slot. It does not execute Package.swift, so it cannot
check the executable product or package dependencies. It applies --remote-build,
including named-machine setup refusals, without contacting a worker; --remote
refuses with --plan. The JSON plan has platform "macos", product and
buildMachine; fingerprint and cacheKey for an eligible cache identity; cacheHit
for a verified local completed artifact; cacheSkipped true when artifact caching
is off or ineligible. provider, prebuild, outcome and expectedMs are null and
basis is 0.

COMPILATION CACHE

SwiftPM 6.5+ reuses compiler outputs across local worktrees, even without a
completed app hit. Local builds share STIM_HOME/compilation-cache.noindex.
Offloaded builds use only their worker checkout's cache. Older SwiftPM keeps
its incremental build path.
Set optimizations.ios.compilationCache or optimizations.ios.swiftCompilationCache
to false to opt out, or optimizations.ios.prefixMapping to false to cache
without mapping checkout paths. Mapped paths also appear in #filePath, so turn
mapping off if the app needs its original absolute source paths; doing so also
skips completed-app cache reuse so SwiftPM builds with original checkout paths.

COMPLETED APP CACHE

Reusing a completed app across worktrees is opt-in with macos.artifactInputs:

  { "macos": { "artifactInputs": { "complete": true,
      "ignored": [], "outputs": [], "localFiles": [], "environment": [] } } }

complete declares pinned, repeatable build inputs and an app that runs after its
original checkout and scratch directory are gone. Do not enable it for mutable
dependencies, build-time network data, undeclared environment or local inputs,
or code that needs its original absolute source paths (including #filePath).
Stim hashes Git-visible repository source, Package.resolved even when ignored,
the development plist, declared resources, Swift/Xcode/SDK identity and CPU
architecture. ignored names exact Git-ignored repository-relative input files;
outputs names generated repository-relative directories already ignored by Git.
localFiles names exact additional private files, relative to the package or
absolute; environment names additional build-time variables. Their values and
contents are hashed locally and never leave this Mac. Symbolic links in source
inventories make the app ineligible. Without a valid declaration Stim compiles
normally and keeps SwiftPM incremental reuse.

A hit comes from the shared build cache (optimizations.buildCache, or a
cache.provider files capability such as S3), or after those miss from an
enabled paired worker with swiftpm-peer-cache that verified the archive. It
skips compilation and placement, then gets this workspace's identifier and name
on a re-signed copy. Corrupt or incompatible entries fall back to compilation;
inputs changed during compilation prevent publication. Ignored bundle files must
be declared in ignored or localFiles for peer reuse. Custom Swift launchers and
SWIFT_EXEC or SWIFT_EXEC_MANIFEST overrides need the original checkout, or they
miss. Explicit local placement, disabled pool members and
optimizations.remoteBuildCache false skip the peer lookup.

BUILD OFFLOAD

--remote-build <local|auto|remote|remote-only|name> overrides STIM_REMOTE_BUILD
and the machine setting remote.build (default auto). auto builds here while this
Mac has capacity. remote and remote-only, and auto on a busy Mac, rank the
approved machines that accept the build by what they hold: the exact completed
artifact first, then this checkout's last build, then another checkout's build
of the project; remote.machines order breaks ties. remote builds here when none
accepts, remote-only refuses, and with auto or remote every offload failure
falls back to a local build. A named machine ignores this Mac's capacity, and
never falls back. When local fallback is unavailable (a named machine or
remote-only), a corrupt worker CAS reports STIM_COMPILATION_CACHE_CORRUPT.
Invalid, unlisted or unpaired selections report STIM_OFFLOAD_REFUSED before
stopping the app or changing its build record.
remote.buildPoolDisabled excludes members from automatic placement, including
its local fallback; explicit local or named placement bypasses it.

Configure remote.machines and approve build access as stim guide settings
describes. The worker needs matching Stim, CPU architecture, Xcode and macOS SDK,
plus network access to fetch package dependencies the first time. It keeps
SwiftPM dependencies in a per-client cache and incremental outputs per
repository, runs fixed swift build commands without JavaScript installs,
prebuild or pods, and receives only the files git lists (tracked and untracked,
not ignored). Resource and catalog sources must be among those files.

With --remote <machine> and --remote-build naming the same machine, the app is
built and run there, so this Mac's Xcode, macOS SDK and CPU architecture do not
have to match, and this Mac's cache is skipped. Any other combination keeps the
match.

The client verifies the returned archive's sha256, bundle identifier,
executable, declared resources and ad hoc signature before replacing the owned
bundle. Failed staging keeps the previous bundle, and no failed artifact is
cached. The build record carries buildMachine, builtOn, errorCode on a typed
failure, offloadedTo for a remote build and offloadFallback when it fell back
here. Placement and failure reasons are in build logs.

AGENT ACTIONS

Launch through stim macos first. For a local launch, use the printed agent-device
command once LaunchServices lists the app. If Stim warns the app is still unlisted,
wait before opening it. Use agentDevice.stateDir and the isolated bundleId from
the launch JSON or status --json if assembling the command yourself.

Use the same AGENT_DEVICE_STATE_DIR for every action, and keep the same --session
if you specify one. A state directory assignment in front of a command applies
only to that invocation:

  AGENT_DEVICE_STATE_DIR='<stateDir>' agent-device open <bundleId> --platform macos --surface app --foreground
  AGENT_DEVICE_STATE_DIR='<stateDir>' agent-device click <ref> --settle
  stim logs --source agent

For a --remote launch, use the command and connection settings in ON ANOTHER
MAC below.

Stim reads agent-device's recorded app-scoped actions and failures into the
workspace's agent feed (stim logs --source agent, Desktop and the phone viewer),
matched by the workspace-specific bundle ID and the current launch's start time.
Open must include --surface app, and agent-device 0.21.23 or later is required
to record it. Open and close attempts, app switches and event log rotation clear
the binding; actions then appear after a new recorded app open. Actions of an
exited or relaunched app, failed opens, native screenshots, generic computer-use
tools and phone Control are not shown. Leave app launch and stop to Stim.

OWNERSHIP AND LOCAL VIEWING

Stim Desktop shows the app in its workspace with Build and run, Open app (local
apps only), Stop and a live preview of the app's front window. A paired phone
shows the app, build and logs, and with a control pairing can click and type.
Capture needs Screen & System Audio Recording, and Open app and Control also
need Device Control and Data Access (Accessibility on macOS 26 and earlier);
you approve the normal macOS requests and Stim never grants or resets them.
Without them, use the normal app window and the workspace logs. stim guide macos
viewing covers the preview, phone Control and window selection.

ON ANOTHER MAC

stim macos --remote <machine> or macos.remote builds the Debug app on this Mac
and runs it on an approved remote Mac over the tailnet, without SSH. The Mac must
be listed in remote.machines and approved: stim remote add <machine> adds it and
makes a setup ticket, a person on that Mac runs stim setup with that ticket
(guide settings), and stim remote list then pins that Mac's stim-server key. A
refusal or an unreachable host fails the command; with a named Mac it never
launches here instead. ios --remote shares remote.machines and its separate
device-host approval; read guide lifecycle hosted-ios for simulator placement
and Metro.

The --remote flag and the macos.remote setting take the placement words of
ios.remote or a Mac name from remote.machines; the flag overrides the setting:

  local        launch here (the default when neither is set)
  auto         launch here unless this Mac is busy (host memory pressure or load
               per core at or above server.maxLoadPerCore), else on a remote Mac
  remote       on a remote Mac first, here only when none has room
  remote-only  never here, so a macOS app never takes focus on this Mac: when
               every Mac that answered is only full or loaded it waits up to
               600 seconds for one with room and then refuses with
               STIM_AT_CAPACITY; with no Mac that could ever take it (none
               configured, unreachable, declined for another reason) it refuses
               at once with STIM_HOSTING_REFUSED and the reason each was skipped
  <machine>    exactly that Mac, with no fallback

auto, remote and remote-only take an approved Mac with room and a load per core
under its own server.maxLoadPerCore: first the Mac the build preference names
(--remote-build, STIM_REMOTE_BUILD or remote.build), then remote.machines order.
Load does not rank them. remote.devicePoolDisabled excludes members from this
automatic placement. A placement word picks the Mac on a new launch and keeps
the recorded one while an app runs there, until stim stop. The command prints a
placement: line with the choice and the skipped Macs. eas and proxy refuse with
STIM_BAD_ARG.

  stim macos --remote mini          # build here, deliver, launch on mini
  stim macos --remote mini --json   # { platform, product, launchId, build, host }
  stim status --json                # environments[].macos.state and macos.host
  stim stop                         # stop the session on mini and confirm it
  stim worktree remove <path>       # also stops it

A workspace has one macOS app: a local stim macos refuses while it runs on a
host, and --remote with a different machine refuses until stim stop. When the
host cannot be reached or does not confirm the stop, the placement stays
recorded; restore the connection and run stim stop again. stop and a
replacement launch end every app bundle the session received. The idle
workspace stop ends a hosted session after maintenance.idleStopHours without
activity, and stim-server stops one whose client has been gone that long (guide
cleanup, IDLE STOP).

The copy keeps the plist's own CFBundleIdentifier; the host runs it as
<id>.hosted<slot> from a fixed slot pool, so the bundle id stays the same across
rebuilds. Running the command again reuses the session and delivers a new copy.
macos.arguments are passed as plain arguments: at most 32, 1024 characters each
and 8192 in total. Empty strings are allowed; NUL, CR and LF are refused. They
are visible in the host's process listings, so do not put secrets there. Older
hosts ignore them and Stim warns to update stim-server there. status --json
shows the arguments the host applied in environments[].macos.arguments.

stim logs, including --errors, --json and --follow, copies the hosted app's
stdout, stderr and exit records from the host into the workspace's
logs/macos-host.ndjson and prints them with the local records; stim stop copies
the last ones, so they stay readable after stop. A host that cannot answer costs
one stderr warning, and logs --json stays valid NDJSON. The host's unified log is
not collected: os.Logger output that is not written to stderr does not appear.

Viewing and controlling the hosted app needs Screen & System Audio Recording and
Device Control and Data Access (Accessibility on macOS 26 and earlier), granted
once on the host to the app that runs stim-server, not to the hosted app. stim
service install runs the server under the signed Stim Host app and shows macOS's
requests on that Mac's screen for a person there to approve. stim service status
shows the grants, and stim doctor here reports an approved host that lacks them.
A server started by Stim Desktop uses Desktop's grants.

status --json reports macos.host { machine, session, appSlot, appAttempt,
bundleId, agent } and the session state (stim guide facts status). Run stim
macos --remote <machine> to launch a stopped app again, or stim stop to clear or
reconcile the placement. While a placement is recorded, gc treats the workspace
as in use. agent says how a coding agent drives the app: { driver: "none",
setting: "hosting.agentDriver" } until the hosting Mac's owner sets that setting
there, or { driver: "agent-device", remoteConfig, command }. remoteConfig is a
mode 0600 file in the workspace directory that holds the credential. Use the
command Stim prints with its workspace-specific --session and --remote-config.
Never print the config file.

Start with agent-device open <bundleId> --remote-config <path> --session <name>,
using macos.host.bundleId and the name in the reported command. The lease allows
open, close, snapshot, wait, find, get, is, click, fill, press, type, focus,
scroll, screenshot and batch on that app only; the agent-device on this Mac must
know the macos-app lease backend. Anything else, including longpress, swipe,
back and the other gestures (those in guide lifecycle are for hosted iOS and
Android), is refused with an agent-device UNAUTHORIZED error
whose details.reason is STIM_AGENT_REQUEST_REFUSED; do not retry it. click <ref>
--button secondary reaches agent-device, but its native macOS backend answers
UNSUPPORTED_OPERATION, so a hosted macOS app has no right click yet.

stop, worktree remove and gc close and disconnect the printed session name and
any AGENT_DEVICE_SESSION in their environment, when agent-device reports it uses
this remote config. Use the same agent-device state directory you used to
connect. If you used another name, set AGENT_DEVICE_SESSION=<your-name> when
stopping, or run agent-device disconnect --session <your-name> yourself. Stim
deletes the config file when the host confirms stop or revocation.

For screenshots and scrolling while a hosted app's window is being shared on
macOS 27, use agent-device 0.21.37 or later on the hosting Mac. Earlier versions
can select the macOS sharing indicator instead of the app window. If a
screenshot is only 132x40 pixels, update agent-device on the host
(https://github.com/callstack/agent-device/releases/tag/v0.21.37).

An SSH script such as mini-desktop.sh maps to: build and launch, stim macos
--remote <mac>; shot, click, key and type, agent-device screenshot, click,
press and type with the reported --remote-config and --session; rclick,
unavailable; quit, stim stop; clean, stim worktree remove from the worktree
root; its concurrent slots, concurrency.maxMacosApps and concurrency.maxDevices
on the host. The agent-device commands work once the host's agent field names
agent-device.

DESKTOP DOGFOOD

This repository's apps/desktop/.stim.json selects the full StimDesktop app,
its development plist, asset catalog, fonts, branding and licences. Its sim-fold
helper is not built. It monitors the regular Stim home alongside the installed
app, with a workspace-specific bundle identifier and separate preferences.
Its launch arguments disable automatic cleanup and notification alerts in this development copy.
Use Window > SwiftUI Playground for in-memory production screen fixtures.

  cd apps/desktop
  stim macos
  stim logs --source build
  stim stop

When using an unreleased CLI from this repository, build the packages first and
run node ../../packages/stim-cli/dist/cli.mjs macos --remote-build local from
apps/desktop. This alone does not bundle a server runtime. To test private
Desktop actions with an unreleased server, follow apps/desktop/README.md's
"Native macOS development prototype" section: stage the server, add its resource, and use
a private Stim home and unused port. Restore those local settings afterward.
`,
  sections: {
    viewing: {
      summary: 'Stim Desktop preview, phone viewing and Control, and window selection for an owned macOS app',
      body: () => `MACOS VIEWING AND CONTROL

STIM DESKTOP

Stim Desktop shows the app in its workspace with Build and run, Open app (local
apps only) and Stop, and a live preview that updates while the app runs. Capture
and Open app verify the recorded executable, bundle identifier, PID and process
start time. Open app rechecks that the captured window is still the app's front
window, or raises the pinned one, then activates the owned app for normal input.
The preview follows the app's front standard window, its main window with any
attached sheet, as the app opens, switches, closes or resizes windows. It never
captures another process's windows, menus or the desktop. Without Device Control
and Data Access (Accessibility on macOS 26 and earlier) Stim cannot tell which
window is in front, so the preview shows only an app whose one window contains
the others. The captured view is read-only.

Capture requires Screen & System Audio Recording (Screen Recording on macOS 14);
Open app also requires Device Control and Data Access. The first native viewer
opening shows one Desktop setup screen for both, with statuses, Request
permissions, Settings and Check again; Permissions on the app card reopens it.
Stim never resets or grants access. Builds never prompt.

PHONE VIEWING AND CONTROL

A paired phone shows native app and build state; tapping the app tile views its
front window through stim-server, which needs read access and its macos-window
feature and rechecks the recorded PID, process start time, executable and bundle
on every frame. It never captures the desktop or another application and offers
no replay. Viewing starts only with an open window. A server advertising
macos-windows also sends a macos-windows event on the frames subscription with
the captured window and the app's windows (id, title and frame in points),
after subscribing and whenever they change.

With macos-window-control and a control pairing, the phone's Control mode clicks,
drags, scrolls and types printable ASCII with an extra-key strip and one-shot
modifiers; macos-keyboard-extended servers accept modified a-z and 0-9 one key
at a time, mapped through the Mac's current keyboard layout. Control posts input
to the owned process without activating it; only when the captured window is not
the app's key window does Stim activate the app, waiting up to one second, and
stim-server logs a controlActivated notice. Clicks on views that reject the first
mouse, such as SwiftUI onTapGesture regions, do not land in the background; use
Desktop's Open app for those. Several clients can hold Control of one app at
once; each client's Control ends on its disconnect, revocation or five minutes
without input, and an input the app refuses ends it for all of them. Each action
rechecks the owned process and the captured window. A modal dialog window
refuses input; input that arrives while the view moves to another window is
dropped. Control takes no CLI device lock and needs Device Control and Data
Access on the host; a refusal ends Control while viewing and logs stay usable.

WINDOWS

With macos-window-select, input.window { session, window: <id from
macos-windows> } pins capture and input to that window and brings it to the
front of the app; window: null follows the front window again. The pin ends when
its window closes or minimizes, or when the last Control session on the app
ends; macos-windows reports pinned true while it holds. Choosing a window while
the app shows a modal dialog, or one that just closed, is dropped without ending
Control. The phone's Control toolbar and Stim Desktop's app card and hosted
viewer offer the same choice as a Window menu. Stim Desktop's local preview pins
without Control. An agent that drives the app through the stim-server protocol
sends the same input.window.

The capture host needs Screen & System Audio Recording. If capture is denied,
open Permissions in Stim Desktop on the host Mac, approve its OS requests and
reconnect the phone viewer. A server started outside Desktop uses its launching
host's permissions. Hosted apps relay through this Mac's stim-server to the
host.
`,
    },
  },
};
