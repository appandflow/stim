# LLP 0014: Native build invocations, artifacts, and signing

**Type:** Decision
**Status:** Active
**Systems:** Builds, Exact, Devices, Metro, EAS, Signing
**Author:** Codex
**Date:** 2026-11-12
**Related:** LLP 0009, LLP 0013

## Use fixed invocations

Do not infer and rebuild commands from project scripts; `stim test` running a project's own `test` script is the one exception ([LLP 0020](./0020-test-offload.decision.md#the-plain-form-reads-the-test-script)). Bare React Native hosts
Metro from the project's dependencies. Expo runs its fixed start command. iOS
and Android use fixed `xcodebuild` and Gradle arguments. An Exact app builds,
through the `exact` plugin `stim plugin add` installs (the plugin passage below), with its own `./exact.mjs ios --no-install` (plus `--release` for
`--configuration Release`), with `EXACT_SIM` naming the
workspace's owned simulator, started only once Stim has booted that simulator,
so Exact never boots or shuts it down. Build-only runs and runs whose
simulator is hosted on another Mac use the same command with no `EXACT_SIM`,
and only for an app whose
`app.json` declares no native modules, because Exact may run code on a
simulator during the build to read an app's native modules. A build worker
builds an app that declares native modules too, next to a simulator the build
owns ([LLP 0009](./0009-build-offload.decision.md#exact-builds)).

A project plugin's manifest can supply the Android build command of a project
type Stim does not bundle
([LLP 0023](./0023-public-api.decision.md#frozen-and-experimental-plugin-kinds)).
The program and its argument list come only from a `package.json` the
machine's owner named in the machine setting `plugins`. The program is an
absolute path, or a bare name that Stim resolves on `PATH` before the spawn; a
relative path rejects the manifest. Stim spawns the absolute result, fills
`{root}` and `{output}` itself and runs the list as written, with no shell.

- The lookup reads a relative `PATH` entry, and the working directory that
  Windows searches ahead of `PATH`, as the plugin's directory, not as the
  project root.
- On POSIX the spawn of an absolute path does no further lookup. A program
  that starts other programs, as the `env` line of a script does, finds them
  by its own rules.
- On Windows the resolved file must be a native `.exe`, and anything else
  fails the build before the spawn. A script starts through an interpreter and
  a `.cmd` or `.bat` file through `cmd.exe`; both are looked up again from the
  working directory, which is the project root.
- An absolute entry in the user's own `PATH` can still name a folder inside
  the checkout. Stim does not filter `PATH`.
- The repository still controls two things: its project setting
  `android.variant` picks between the declared `debug` and `release` lists,
  and the program reads the project's files as its input.

The same passage covers a `kinds.project` 2 plugin's macOS build,
`targets.macos.build` with `"output": "app"`. The program and argument rules,
the `PATH` lookup from the plugin's directory and the spawn with no shell are
the Android ones. `{output}` is a path ending in `.app` in an empty folder of
the workspace's state, and the command writes one app bundle there. Stim then
moves that bundle into the workspace's macOS folder, gives it the workspace's
bundle id and name, writes the files the manifest's `resources` declares into
`Contents/Resources`, signs it ad hoc as it signs a Swift package's app but
keeping the entitlements and hardened runtime the export signed it with, and
runs it with the `stim macos` launch, logs and stop
([LLP 0017](./0017-macos-app-supervisor.decision.md)). The build is never
cached and never goes to a build machine; `--remote` places the app like a
Swift package's ([LLP 0023](./0023-public-api.decision.md),
[#7040](https://github.com/appandflow/stim/issues/7040)). Maintainer decision: "Yes, declared command", 2026-12-01
([comment](https://github.com/appandflow/stim/issues/6599#issuecomment-7321661814)).
The question was whether to add a macOS target to the plugin contract so
`stim macos` can build and run Godot's macOS export, and the chosen option
read: "Manifest `targets.macos.build.{debug,release}` with `output: "app"`,
like Android: Stim runs the declared export, then copies, re-identifies and
re-signs the bundle and runs it with the existing `stim macos` launch, logs
and stop. Extends the LLP 0014 fixed-invocation passage to macOS." The
`{output}` path, moving the bundle rather than copying it, refusing a bundle
that is a symbolic link or holds one resolving outside it or nowhere, running
one plugin macOS export at a time on a Mac (Godot writes the entitlements it
signs with to a fixed name in the user's temporary folder, which `TMPDIR` does
not move, and deletes it when it ends), and building only `debug`, because `stim macos`
has no configuration selector, are choices of the pull request for
[#6784](https://github.com/appandflow/stim/issues/6784), not the maintainer's
words. Which configuration selects `release` is an open product question.

Stim owns port and device selection, build selectors, and lifecycle cleanup. Fixed calls keep those choices explicit. Exact needs the owned simulator only for a native-module roster read, so it can build without booting a device when the manifest declares no modules. [Exact iOS recipe](https://github.com/appandflow/stim/pull/5397), [Exact build-only support](https://github.com/appandflow/stim/pull/5451). The plugin passage is meant to keep the rule's purpose: the person who owns the machine chooses the program and its arguments, and neither the manifest rules nor Stim's lookup let a checkout replace them. The maintainer decided that the Android target is built ([comment](https://github.com/appandflow/stim/issues/6599#issuecomment-7236966014)) and approved this passage ([comment](https://github.com/appandflow/stim/issues/6599#issuecomment-7240810807)).

A project plugin that declares `kinds.project` 2 builds its iOS target
through its module
([LLP 0023](./0023-public-api.decision.md#frozen-and-experimental-plugin-kinds)),
which the machine's owner chose by naming the plugin in `plugins`. For each
build the module returns the program, its argument list and its environment;
the program is an absolute path and may be inside the checkout, as Exact's
`./exact.mjs` is, so it can run the project's own scripts. Stim runs the list
in the project root with no shell through its exec wrapper, next to the
workspace's owned simulator once Stim has booted it, and reads the app the
module names from the build's output. The module may also run a program in
the project root through the host's `exec`, under the operation's
cancellation. The trust boundary here is which module the owner listed, not
the shape of the command: the manifest rules above do not apply to a
module's programs, and the purpose stated for them, that a checkout cannot
replace the program, does not hold for a module's build. Maintainer decision: "Accept all", 2026-11-28
([comment](https://github.com/appandflow/stim/issues/6599#issuecomment-7248276376)),
which accepted D1 as shown: "A plugin's module may run a program inside its
own checkout". The absolute-path rule for the program and the wording of this
passage are choices of the pull request that added them, not the
maintainer's words.

The iOS module has a fresh worker for each operation. Stim owns
`host.exec` in the parent and aborts and drains its work when the operation
ends, including on timeout or cancellation. The worker isolates the module's
lifetime and shares Stim's OS permissions. Programs the module spawns directly
are outside the host's exec cleanup.

Stim calls the module's compiler result member for diagnostics and accepts an
app only after a successful compiler exit. On POSIX, Ctrl-C and `stim stop`
give the managed compiler group up to two seconds after SIGINT before SIGKILL.
A second Ctrl-C skips the grace period and waits for bounded compiler cleanup.
SIGTERM gives the compiler leader the same grace period. Stim holds the build
and workspace claims until the group drains and retains them if cleanup cannot
be verified. Module iOS compilation runs locally on macOS, and a plan that
requires module compilation on another OS refuses even when an approved build
Mac is available.

## Local macOS agent actions use the native backend

`stim guide agent` routes both SwiftPM and plugin-built macOS apps to
`stim guide macos` so agents find the workspace's isolated bundle ID, state
directory, placement and stop instructions. The macOS guide and the local
launch hint set `AGENT_DEVICE_MACOS_APP_BACKEND=native` (and `stim agent-device`
sets it automatically along with `AGENT_DEVICE_STATE_DIR` and `--surface app`)
to avoid the XCTest runner, which can bring the app to the foreground during
interaction.

Maintainer decision: "can we also update stim guide to say to use native backend, also doesnt the main agent guide not route agents working on macos to stim guide macos? I feel like we shouldnt need to tell them explicitly to read it", 2026-12-10.
[Issue #7293](https://github.com/appandflow/stim/issues/7293).

## SwiftPM compilation cache

Local and offloaded `stim macos` builds use SwiftPM's build-cache options when
the selected `swift build` advertises them (introduced in SwiftPM 6.5).
Local worktrees share the registered `$STIM_HOME/compilation-cache.noindex`.
As with Xcode, an offloaded build uses and recovers only the compilation cache
in its worker checkout's Stim home. Each build keeps its incremental outputs
in its scratch directory. Workers still share SwiftPM downloads per client,
and `swift` keeps its ambient `TMPDIR` so its global locks agree with other
invocations.

Stim leaves older SwiftPM invocations unchanged: forwarding the low-level
compiler flags to the default Swift Build backend fails on Swift 6.4
([swift-package-manager#10562](https://github.com/swiftlang/swift-package-manager/issues/10562)).
On supported toolchains the existing `optimizations.ios.compilationCache` and
`optimizations.ios.swiftCompilationCache` opt-outs disable Stim's SwiftPM
caching. Use `optimizations.ios.prefixMapping` to control path mapping for
compilation reuse across worktrees. Mapped paths also appear in `#filePath`. Opt
out of mapping if the app reads from its source paths. Stim passes advertised
disable flags to override SwiftPM package and global settings. When Stim
cannot rule out mapping, it treats the output as mapped for artifact reuse.
An opt-out rejects mapped apps from local, provider and peer caches, even on
older SwiftPM clients. Unmapped apps remain eligible, but peer receipts must
match the current build compatibility version: compat 13 receipts miss on
compat 14, even when unmapped.

Maintainer decision: "Can u file and build the feats", 2026-12-09
([#7272](https://github.com/appandflow/stim/issues/7272)). The capability gate,
worker cache scope, and reuse of the existing Apple compiler options are
implementation choices.

## Consume an existing EAS build

The explicit `ios|android --eas-profile <name>` path downloads a compatible
completed EAS development build instead of compiling locally. Delegate profile
resolution, fingerprinting and artifact caching to fixed EAS CLI invocations.
Coordinate downloads by EAS project and build ID. A miss prints the EAS build
command; `--eas-profile` never starts a cloud build. Physical devices use the existing
lease and iOS provisioning gates. EAS device failures print EAS registration
and rebuild remedies; they never register devices or change signing accounts.
Preserve Stim device ownership, Metro and launch semantics.

EAS knows the profile, its resolved environment and the fingerprint of the artifact. Delegating matching to EAS keeps Stim on the same compatibility rules and leaves cloud build creation to the person or pipeline that requested it. [EAS development builds](https://github.com/appandflow/stim/pull/760).

## Fall back to EAS Build when no build slot is free

`remote.easBuildFallback` names an eas.json development profile and is unset
by default. A run whose placement is `auto`, that misses every cache and
reaches build admission with no free build slot here, after no remote machine
took the build, builds on EAS Build with that profile instead of waiting. It
first looks for a finished EAS build of the same EAS fingerprint, which costs
nothing; otherwise it starts one with `eas build --no-wait`, polls
`build:view`, and downloads the result the way `--eas-profile` does. An
interrupt, a SIGTERM or Stim giving up on polling cancels a build it started.
On POSIX, `eas build` and `eas build:cancel` run in their own process group, so
a terminal Ctrl-C reaches only Stim, which lets the submit print its build ID and
then cancels it; a second Ctrl-C or a terminal hangup interrupts the submit and exits. A
profile that sets `autoIncrement` never starts one, and neither does an
`expo-updates` project with an `ios` or `android` native project file that Git does not
ignore, or with a `.easignore` at the project or repository root, because `eas build` would edit version or native config files in the
checkout. eas-cli matches `.easignore` with its own matcher, which Git cannot reproduce, so Stim refuses rather than guess. On Android, EAS
creates a keystore for an app that has none, as a manual `eas build` does. Release builds, physical devices, explicit
selectors, `--no-build-cache`, `--eas-profile` and any placement other than
`auto` never fall back; when eas-cli cannot build it, the run says why and
waits. The fallback never stores into Stim's build cache, and the disk hard
floor still refuses the whole run first.

Maintainer decision: "can we implement automatic fallback to eas build, where it would build on eas when full", 2026-12-07 ([#7057](https://github.com/appandflow/stim/issues/7057)).

Before it submits, the fallback records the build in a machine ledger,
`~/.stim/machine/eas/builds.json` (outside `STIM_HOME`, like the EAS session
ledger), with its owner process identity, EAS project ID, platform and profile,
and puts the entry key in the EAS build message. It starts no build when it
cannot record one or read its own process identity. The entry gets the identity
of the `eas build` child once it starts and the build ID once `eas build`
prints it, and is dropped when the build ends or Stim cancels it. A later
fallback run of the same EAS project and platform, from any checkout, settles
the entries whose owner is gone: it cancels a build with a recorded ID if EAS
still runs it and drops the entry, printing the cancel command when that
fails; it keeps an entry whose `eas build` still runs; otherwise it looks for
the key among the running builds' messages, listed once per sweep after it has
read every submit's state, cancels what it finds, and drops the entry when it
found the build or the list was complete. This covers a crash, a SIGKILL, or a
supervisor that kills Stim's process group while the submit, which runs in its
own session, keeps uploading. The fallback reads the build ID from `eas build`'s
stdout pipe, so a submit that outlives Stim cannot report its ID; the key in the
message is how a later run finds that build without a second output channel.

Maintainer decision: "Use recs", 2026-12-08 ([comment](https://github.com/appandflow/stim/issues/7070#issuecomment-7521337094)): no fallback for an explicit `--remote`, not on by default, `stim ios build` and `stim android build` later, one profile per platform only on request, and a ledger of started EAS builds.

Admission is the single point where a build is known to compile here, so the
probe there sees the real queue, and a slot that is free is taken at once.
EAS Build is billed per build, so the fallback stays opt-in and the first step
reuses a finished build of the same fingerprint before starting another. The
disk hard floor guards the whole run, including the install of an EAS
artifact, so it is not a trigger.

## Select the build and its target

The supported build selectors are `ios --scheme <name>`, `ios --configuration <name>`, and
`android --variant <name>`. `ios --device-type <name>`, `ios --runtime
<version>`, `android --system-image <id>`, and `android --device-profile <id>`
select the model and version of the owned simulator or emulator for one
invocation, overriding `ios.deviceType`, `ios.runtime`, `android.systemImage`,
and `android.deviceProfile`; a name that is not installed refuses with
`STIM_BAD_ARG` and prints the installed names.
`android --device [serial]` and
`ios --device [udid]` select a connected physical device, and take
`--wait <seconds>` or `--no-wait` for the lease on it. Non-Debug iOS
configurations and Android variants ending in `Release` skip Metro.

Target overrides apply to one invocation so a build or simulator selection
does not change the workspace's defaults.

When a React Native or Expo app's scheme cannot be selected, the STIM_NO_SCHEME
refusal leaves out the schemes CocoaPods generated under `Pods/Pods.xcodeproj`,
keeps any name the workspace or an app project shares, and says how many it left out. Its
remedy then names the `xcodebuild -list` command that prints the full list,
since the filter can miss a layout such as a nested app project.

Maintainer decision: "Ok", 2026-12-08, choosing to merge the CocoaPods filter with one remedy line pointing at `xcodebuild -list` ([comment](https://github.com/appandflow/stim/issues/7058#issuecomment-7519849885)).

Without `--scheme` or `ios.scheme`, a native Xcode app whose directory has one
`.xcodeproj` and several runnable schemes uses the shared scheme with exactly
that project's name, when that scheme runs a target of that project. Stim
refuses and lists the candidates when no candidate or more than one has the
name, when the match is a target's automatic scheme (Xcode may not create it
once the project shares others), or when the directory has more than one
`.xcodeproj`. A name that matches only in another case does not count, so the
default always agrees with what `--scheme <name>` selects. `stim device provision ios`
selects through the same rule, as React Native provisioning does, and still
lists its account changes and asks before applying them.

Maintainer decision: "Ok", 2026-12-08, choosing to use the React Native rule for native projects too ([comment](https://github.com/appandflow/stim/issues/7098#issuecomment-7520290304)).

## Native Xcode projects in either file format

A native Xcode project is read from its `project.pbxproj` or from the JSON
`project.xcproj` that Xcode 27.2 writes, through the published `xcode-project`
package. Both formats translate into the same object graph, so Stim's container,
scheme, target, platform, configuration and Swift package selection stays
shared, without shipping a compiled Swift binary (such as
apple/xcode-project-format or tuist/XcodeProj) or paying the multi-second cost
of `xcodebuild -list` and `-showBuildSettings`, which also cannot tell
application schemes from package schemes. Per-configuration build settings in
`project.xcproj` are the flat settings split by their `[config=...]` condition,
with `*` and `?` wildcards. As in xcodebuild 27.1, a key without that condition
wins over a wildcard condition, which wins over a configuration's name.

A bundle with both files refuses, as Xcode 27.1 does (`xcodebuild` reports the project as having multiple definition files), including a project that used to read `project.pbxproj` with a stray `project.xcproj` beside it. A base configuration stored as an anchor plus relative path (an `.xcconfig` inside a synchronized folder) is resolved in both formats for platform selection and read as a build input; a `project.pbxproj` that uses one used to ignore it. A `project.xcproj` that lists
`required-capabilities` refuses as a format this version does not read; doctor
reports that as a note, since the project needs no fix. A `project.xcproj`
project builds without artifact caching until Stim resolves its build inputs;
the compilation cache still applies.

Maintainer decision: "Can we support both formats? Would a 3rd party lib makes sense here if it performs well?", 2026-12-08, choosing to support both formats and to weigh a third-party parser ([comment](https://github.com/appandflow/stim/issues/7152#issuecomment-7531948045)).

## Native Gradle apps run under Isolated Projects

A native Gradle app builds with the project's own Gradle mode: Stim does not
pass a property that turns Isolated Projects off, so the build runs the way the
project's developers run it. With Isolated Projects on Gradle 8.11 and later,
the init script registers its per-project hooks through `gradle.lifecycle.beforeProject` and shares what
the root task needs through a build service, because Isolated Projects forbids
`allprojects` and gives each project its own copy of a lifecycle action.
Below 8.11 Stim refuses Isolated Projects and names the property to change:
Gradle 8.8 to 8.10 configure only the projects the requested task needs, so the
root cannot find the application module. Configuration-on-demand is refused
unless Isolated Projects is on, which ignores it from 8.11. Doctor does not read
`gradle.properties` for either mode; the build refuses within seconds with the
property to change, and a static check would have to repeat Gradle's property
precedence and version rules.

Maintainer decision: "Support it (c)", 2026-12-08 ([comment](https://github.com/appandflow/stim/issues/7153#issuecomment-7531843144)).

## Release cache hits use current JavaScript

A release
cache hit must inject the current JS into a copy of the artifact. A swap
failure must run a full build; it must never install stale JS. Android swaps
require an emitted-asset manifest match, then `zipalign` before `apksigner`.

A release app has no Metro to supply new JS. Native reuse is only valid if Stim can replace the bundle and assets in a copy and produce an installable artifact. [Android release cache](https://github.com/appandflow/stim/commit/69e8493e389b00e6c084b571cf881f55388fe172).

## Release and plugin launches wait one second

A Release launch, a plugin launch and a hosted device launch with no bundle to
observe wait one second after the launch, then require a live app process.
For an Android app on this machine's emulator or device, when no process
carries the package name at that check, Stim probes again every half second
until 10 seconds after the launch, and a process first seen on a later probe
must still have the same pid on the next one. No probe starts after the 10
seconds other than that confirming one, and a probe in flight runs to adb's
own timeout, as the first probe does.

Reason: the wait is what keeps an exit code for an app that crashes at start,
but the app keeps starting during it, so every second is added to the
command's run time only. An app that crashes between one and three seconds
after launch is reported as launched. Maintainer decision: "use ur recs for all
of them", 2026-12-07
([comment](https://github.com/appandflow/stim/issues/6946#issuecomment-7489369964)),
which chose the one second wait now and a plugin readiness signal once the
dev-server protocol exists.

On a loaded emulator the forked app process can take longer than a second to
carry the package name, so one probe reported a running app as exited
([#7125](https://github.com/appandflow/stim/issues/7125)). The probes until 10
seconds cost only an Android app that crashes at start, which is reported
later.

## Provisioning is an explicit operation

An iOS device build is always signed, Debug included. Before Stim installs or
re-seals a device app, the signing gate reads the bundle's own
`embedded.mobileprovision` and refuses one that is missing, expired, carries
no `ProvisionedDevices` list (App Store and enterprise profiles), or does not
name the target UDID. Stim re-signs only copies it makes, with an identity
present in the keychain: the one the profile's certificate names, or the one
`ios.signingIdentity` pins. A build never passes signing flags to `xcodebuild`,
in particular never `-allowProvisioningUpdates`, because a build must not mutate
an Apple Developer account. Only `stim device provision ios` passes it, after it
lists the account changes and they are confirmed at a prompt or with `--yes`; no
other command calls it. Stim installs only onto a device it drives in this
run: an owned simulator or emulator, a physical device named by `--device`, or
the remote device `--remote` targets. Do not add distribution flows: no store
upload, no TestFlight, no over-the-air install page, no reconstruction of the
project's own delivery pipeline. Archives, `.ipa` export, store signing, and
distribution remain out of scope.

An ordinary build must not create profiles or register devices in an Apple Developer account. The install gate verifies the exact app and hardware, and the separate provisioning command shows account changes before applying them. [Device signing design](../docs/specs/2026-09-01-ios-device-release-design.md), [Explicit provisioning](https://github.com/appandflow/stim/pull/3841).

## Stim regenerates a gitignored native directory clean

On a cache miss, a gitignored Expo `ios/` or `android/` that Git tracks nothing
under, and whose workspace prebuild record is not current, is regenerated with
`expo prebuild --clean`, and Stim prints `ios/ not generated from this
fingerprint -> regenerated clean`. That covers every record kind the plan calls
`regenerate`: a record of another fingerprint, `unrecorded`, `moved`,
`unfinished` and `earlier` (below). Maintainer decision: "Always clean, keep
Pods (Recommended)", 2026-12-08,
[on #7136](https://github.com/appandflow/stim/issues/7136#issuecomment-7524580068).

Reason: running the project's config plugins a second time over a directory
they already edited breaks plugins that are not idempotent. On
bluesky-social/social-app the widget, share and App Clip plugins add their Xcode
targets again and `pod install` fails, whether the directory came from the
project's own `expo prebuild` (#7064) or from an earlier Stim run before an
`app.config.js` change (#7136); on Android a plugin throws on its second pass.
The CNG fingerprint does not read the gitignored directory, so `--clean` leaves
the cache key unchanged. Maintainer decision: "If not i am fine using clean",
2026-12-08, [in reply to whether `expo prebuild --clean` changes the
fingerprint](https://github.com/appandflow/stim/issues/7064#issuecomment-7519620084).

The in-place update this replaces, `expo prebuild --no-clean`, came from #4063
and #4064: `--clean` deletes the directory with `ios/Pods`, so every fingerprint
change reinstalled every pod. That reason no longer holds, because the clean run
keeps the Pods. Maintainer decision: "Would really want ot not regress on
running pod install when bot needed", 2026-12-08, [on the cost of the clean
run](https://github.com/appandflow/stim/issues/7064#issuecomment-7519862585).
Before it, Stim renames `ios/Pods` and `ios/Podfile.lock` into `.stim-ios-aside`
beside `ios/`, on the same volume, and renames them back after the prebuild,
whether it succeeded or failed. The directory sits in the project tree, not
under `$STIM_HOME`, because only a rename on the same volume avoids copying
Pods. The `pod install` that follows then only re-integrates. When they cannot
be put back, because `ios/` is gone or the prebuild wrote its own copy, Stim
drops the moved copy, prints a dim `pods` line, and that install starts from
scratch. A run killed during the prebuild leaves `.stim-ios-aside` behind; the
next prebuild of `ios/`, clean or into a missing directory, puts it back or
removes it. Stim treats that name as its own only when it holds nothing but
those two entries, and otherwise leaves it alone and installs from scratch. A
build worker does not do this; it always regenerates with `--clean` and a full
install. On Android the clean run deletes `android/.gradle` and the build
directories, which Gradle rebuilds from its shared build cache; Stim keeps
`android/local.properties` the same way, in `.stim-android-aside`, because it
can name the Android SDK that Android Studio found.

Before every local prebuild Stim replaces the record with the unfinished
marker, so a run that fails or is killed before its record is written cleans
again on the next run, even when the app config was reverted to the fingerprint
the old record named.

Hand edits under a gitignored `ios/` or `android/` are lost on every
regeneration, so on every fingerprint change and once after a fingerprint schema
bump or a checkout move. The lifecycle guide tells users to keep such changes in
the app config or a config plugin.

An untracked directory that Git does not report as ignored, in a project with no
Git repository or one whose ignore rule is `ios/*` rather than `ios`, keeps the
in-place update: `expo prebuild --no-clean` on Expo SDK 57 and later, plain
`expo prebuild` before it. Stim cannot
tell such a directory from one the user keeps by hand, so it does not delete it.

## A prebuild record of an earlier Stim does not block a build

A generated, untracked Expo `ios/` or `android/` whose workspace prebuild record
an earlier Stim wrote is regenerated: the record is the bare hash string of Stim
1.40 (compat C31, ends 2.1.0) or an object with a lower fingerprint schema. Such a
record proves that Stim generated the directory, but its hash cannot be compared
with the current one, so Stim treats it like a record of another fingerprint and
regenerates it as the section above describes: clean with the Pods kept when Git
ignores it, in place otherwise. A directory Git tracks is never regenerated. A
record this Stim cannot read, a higher schema or a shape no Stim wrote, still
refuses with `STIM_PREBUILD_FAILED`, and the remedy names a move to a dated name,
`mv ios ios-<date>`, that cannot nest inside an existing directory.

Only shapes a Stim wrote read as `earlier`: the bare 40-digit hash, and an integer
`schema` from 2, the first that wrote records, below the current one. Any other
string or number is unreadable.

Because an `earlier` hash cannot be compared, the regeneration fires on the
first run after an upgrade in every generated, untracked worktree, whether or
not anything changed, so hand edits under a gitignored `ios/` or `android/` are
lost there once.

Reason: a schema bump, or the move from Stim 1.40, would otherwise refuse every
Expo worktree once, with advice that did not fit an upgrade (#5623). The
coordinator chose this in the lane brief for #5623 on 2026-11-12, not the
maintainer; the issue left it as a product decision. The maintainer decision on
#7136 above covers how the directory is regenerated.

## Pods follow the Podfile and autolinking

Before a React Native or Expo iOS build, Stim runs `pod install` when Pods is
absent, when `Podfile.lock` and `Pods/Manifest.lock` differ, when the Podfile's sha1 differs from the `PODFILE CHECKSUM` that
`pod install` wrote into `Podfile.lock`, or when the fingerprint's `autolinking`
rows differ from the ones recorded for the checkout's Pods. Stim records those
rows in workspace state, per iOS directory, after each `pod install` it runs;
after a prebuild, it records the rows the prebuild left. A checkout with
installed Pods that pass the other checks and no record adopts the rows of its
first iOS fingerprint, on a cache hit too, without running `pod install`. A
build worker applies the same rule, except that it compares the `autolinking`
rows only for a client that leaves `pod install` to it, and it adopts nothing:
for such a client, Pods it finds with no record get one `pod install`. When
that install changes `Podfile.lock`, for instance by adding the pod of a new
package, the next sync restores the client's lock, so each later build on that
worker installs again until a Mac commits the new lock. Those builds stay
correct; a client lock that the worker's `pod install` rewrites already repeats
the install the same way without this rule.
A `pod install` that runs outside a build, by hand, from `stim worktree warm
--refresh` or from `stim doctor --fix`, leaves the record as it was, so the next
build whose rows differ installs once more. A record that cannot be written
costs the same single extra install, and so does an Android-only package that
the React Native config lists, since the `autolinking:rn` row hashes every
dependency.
A native Xcode build computes no fingerprint, so it compares only the Podfile
checksum. `stim worktree warm --refresh` keeps its own rule, Podfile.lock moved
or Pods/Manifest.lock differs: a `pod install` there would rewrite the source
checkout's tracked `Podfile.lock`, and later refreshes refuse a dirty source
checkout. The first build in each worktree applies the rest.

Reason: adding a native package or editing the Podfile changes neither lock, so
builds compiled against the old Pods and reported OK while the new module was
missing at runtime ([#7076](https://github.com/appandflow/stim/issues/7076)).
Both signals cost one file read and a hash, and the fingerprint already holds
the autolinking rows, so a build with no native change runs no `pod install`.
Adoption keeps a warmed worktree, whose carried Pods have no record, from
reinstalling them and rewriting the path-dependent checksums of its tracked
`Podfile.lock`. It leaves two cases uncovered: a native package added before a
checkout's first iOS fingerprint, over Pods Stim did not install, and a cache
entry an earlier Stim stored from stale Pods, whose hit adopts the same state.
A client with Xcode runs its own `pod install` before it sends the build, so the
`Podfile.lock` it syncs already reflects its autolinking, and the worker refuses
any `pod install` of its own that rewrites that lock, for instance the
`COCOAPODS` line when the worker's CocoaPods version differs. Comparing the rows
there would only add refusals. A client without Xcode never moves its lock, and
the worker accepts a rekey that changes only `Podfile.lock`, so the rows are the
only signal there, and only the worker's own runs install its Pods, which is why
it does not adopt.

## A React Native build warns when the PATH Node misses the installed pin

A React Native or Expo build that runs the project's Node code on this machine
reads the Node pin that `withProjectNode` finds for the app (`.nvmrc`,
`.node-version`, `.tool-versions` or `volta.node`, from the app directory up to
the repository root). It does so once, just before prebuild or `pod install`
runs here, or before a local compile. When an installed Node matches the pin
exactly and the `node` on `PATH`, run in the app directory without
`NODE_OPTIONS`, does not satisfy the pin, the run prints a build warning and
continues. The warning names that Node's directory and `nvm use <version>`,
plus `./gradlew --stop` on Android and the `NODE_BINARY` line of
`.xcode.env.local` on iOS, because a warm Gradle daemon and that file keep the
Node of an earlier build. Stim does not put the pinned Node on the build's
`PATH`, edit project files, or stop Gradle daemons. Cache hits, offloaded
builds with nothing to prepare here, EAS builds, the offload worker, and native
Xcode, Gradle and plugin builds, which do not run the project's Node code,
print nothing.

Reason: Gradle, CocoaPods and the bundle phase run the project's Node code with
the `node` the shell gives them, and a mismatch otherwise fails only after the
full compile, with nothing pointing at Node
([#4078](https://github.com/appandflow/stim/issues/4078)). Switching Node inside
the build would not reach a Gradle daemon that is already running.

Maintainer decision: "use ur recs for all of them", 2026-12-07 ([comment](https://github.com/appandflow/stim/issues/4078#issuecomment-7489369014))

That decision chose a refusal. [#7006](https://github.com/appandflow/stim/pull/7006)
ships a warning instead, as the coordinating agent's choice after review, not
the maintainer's: Stim Desktop and stim-server run builds with the login-shell
environment they captured at launch, where the remedy cannot be applied, so a
refusal stopped builds that succeed on `main`. Two further exceptions are the
implementing agent's choice. A pin older than Stim's own Node floor gets no
warning, because Stim cannot run on that Node, and `website/docs/requirements.md`
tells those projects to run Stim on a newer one. A `PATH` Node that Stim cannot
read, or a pin Stim fails to read, gets no warning, since nothing shows that
it differs.

## Doctor warns about an Android project under /tmp

When `stim doctor` checks Android for a React Native or Expo project whose real
path is under the real path of `/tmp`, and `/tmp` is a symlink (on macOS it
resolves to `/private/tmp`), it reports a "costs time" finding: native Android
builds there can fail, and the fix is to clone or move the project outside
`/tmp`. With `--platform android`, or for an Expo project, doctor reports it
whether or not `android/` exists yet, since an Expo project generates it on its
first `stim android`; a bare React Native project without `android/` gets no
finding unless `--platform android` is given. `stim android` does not refuse to
build there.

Reason: CMake reports the library paths of a tree under `/private/tmp` with
the `/tmp` spelling, and the library is then never copied to the
`intermediates/cmake` folder another native module links from. Reading the
Android Gradle plugin's source, it compares those paths lexically with the real
build folder; that part was not instrumented. The build then
fails in ninja with "missing and no known rule to make it", which points at
the library rather than the location
([#7169](https://github.com/appandflow/stim/issues/7169)). Opening the project
through `/private/tmp` does not help. Stacks that link through prefab build
fine there, which is why this is a warning and not a refusal.

Maintainer decision: "Sure", 2026-12-08 ([#7169](https://github.com/appandflow/stim/issues/7169)).

## The build ledger records compile-cache counts

A build ledger record (`$STIM_HOME/builds/builds.ndjson`) of a run that
compiled carries the counts its compile caches reported. `compilerCache
{ kind, hits, total }` comes from Xcode's `N hits / M cacheable tasks` note
(`xcode`) or the workspace's ccache stats log (`ccache`). `gradleTasks
{ total, executed, fromCache, upToDate }` comes from Gradle's
`N actionable tasks:` line. A field is absent when its cache reported nothing,
so an artifact-cache hit has neither. The run's JSON payload keeps its
`compilationCache` and `ccache` fields and gains no Gradle field.

Reason: Stim printed these counts and dropped them, so nothing could say how
often the compile layer hit over a day or a week. Gradle omits zero categories
and writes `task` for one, so a missing category records 0. Only `fromCache` is
a Gradle build-cache hit; `upToDate` is Gradle's incremental check in the same
worktree. An offloaded Android build records the worker's ccache counts but no
`gradleTasks`: the worker result has one compile-cache slot, and adding the
Gradle counts to it would change the offload wire.

Maintainer decision: "Can we try to save more stats for those caches? sccache, ccache, cas?", 2026-12-17
([#7484](https://github.com/appandflow/stim/issues/7484#issuecomment-7825228909)).
The field names and shapes are implementation choices.

## Builds that launch no app take a build slot

`stim build rust` and `stim build -- <command>` run a build Stim does not
otherwise start (a Rust crate, a Swift package, a Gradle task, a script) under
one of the `concurrency.maxBuilds` slots that app builds take. The run waits in
the same arrival order, and `--wait` and `--no-wait` bound the wait as in
`stim test`. The output and the exit status are the command's own.

It shares the code of [`stim test`](./0020-test-offload.decision.md#test-slots-and-the-local-test-command)
that leads the process group, stops it on a cancel and keeps the slot while any
process of the group lives. `CARGO_BUILD_JOBS` is set to the count `stim test`
derives, from `concurrency.maxBuilds`, unless the environment or a Cargo config
sets it. It is set for every command, since a script may call Cargo. The
compiler cache is used only when the command is `cargo` itself: a script may
enter a package whose own Cargo config sets another wrapper. The command gets
the caller's environment, without the
[services' values](./0027-workspace-services.decision.md#commands-get-the-services-env)
that tests get: a value recorded for a service, even a stopped one, would win
over what the caller set.

Whatever takes a build slot names its claim in `STIM_BUILD_RUN` for the
processes it starts: `stim build`, an app build whose build command calls
`stim build`, a service start. A Stim build that inherits it takes no slot while
that claim is held, since it would wait for its own parent. The claim names the
directory the run started in, and a checkout that contains it counts as in use.

An app build is counted in the machine's capacity by its build record. A
`stim build` run and the build step of `stim test` have none, so their slot is
marked `standalone` and counted instead. Automatic placement then sees them.

Not included yet: `--list`, more kinds, and freeing disk space before the
build.

Maintainer decision: "Would it make sense to habe smt like stim build?" / "Can u
file and build the feats", 2026-12-09, and "Stim should wait automatically if no
build slots are available"
([#7271](https://github.com/appandflow/stim/issues/7271)). The first kinds, the
job count and the marker were chosen by the pull request for #7271.

### A build on another machine

`stim build --remote <local|remote|remote-only|machine>` runs the command on a
paired machine through the
[remote test run](./0020-test-offload.decision.md#test-runs-on-a-worker): the
same sync, area, dependency install, output, cancel and checkout queue. It
differs in what it takes there: one of the worker's build slots, in the same
arrival order as the worker's own builds and counted in its capacity and
`server.maxOffloadedBuilds`. `server.buildsPaused` there refuses it. The default is `local`, and there is no `auto` and
no setting: what the command builds stays on the worker, so a build moves only
when the caller asks. `remote` runs here when no machine takes the build.
`remote-only` and a machine name wait for a build slot there, bounded by
`--wait` and `--no-wait`.

The command is any the client names, so the worker's test approval covers it,
and a build approval, which allows app builds only, does not. `test.offer` and
`test.start` carry `slot: "build"`. A worker that knows only test slots does not
repeat it in its offer, and the client then refuses that worker instead of
building under a test slot.

A lost connection stops the build, and its slot and area stay held until every
process of its group has exited, so no second build starts beside one that still
runs.

The worker's job count and compiler cache apply, not the caller's environment. A
`stim build` the command starts there runs under the same slot: the worker holds
a slot in the area's own Stim home for as long as the command runs.

`remote.buildPoolDisabled` applies as for an app build: `remote` and
`remote-only` pass over a disabled machine, and `remote` does not come back to a
disabled `local`. A machine named explicitly takes the build.

The local default and the use of the test approval are choices of the coordinator
of #7271, not maintainer decisions.

## Code

- [`stim build`](../packages/stim-cli/src/commands/build.ts) and [the command run under a slot](../packages/stim-cli/src/engine/slot-command.ts).
- [Exact invocation](../packages/plugin-exact/src/exact-plugin.ts), [EAS build selection](../packages/stim-cli/src/engine/eas-build.ts), and [iOS profile validation](../packages/stim-cli/src/engine/ios-profile.ts).
- [Provisioning command](../packages/stim-cli/src/commands/device-provision.ts), [Android artifact path](../packages/stim-cli/src/commands/android/artifact.ts), and [iOS artifact path](../packages/stim-cli/src/commands/ios/artifact.ts).
- [Build ledger record](../packages/stim-cli/src/engine/build-ledger.ts) and [Gradle task summary](../packages/stim-cli/src/engine/gradle.ts).
- [Prebuild planning and the clean regeneration of a gitignored directory](../packages/stim-cli/src/engine/prebuild.ts).
- [The doctor finding for a project under /tmp](../packages/stim-cli/src/diagnostics/doctor.ts).
- [Native Xcode project selection](../packages/stim-cli/src/integrations/native-xcode-project.ts) and [native Xcode input fingerprinting](../packages/stim-cli/src/integrations/native-xcode-inputs.ts).
