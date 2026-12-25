---
title: 'Command reference'
sidebar_position: 1
description: 'What each Stim command does, in one place'
---

import StimTabs from '@site/src/components/StimTabs';
import Tabs from '@theme/Tabs';
import TabItem from '@theme/TabItem';

:::note[Command examples]

Commands use `stim`. If Stim is not installed globally, replace `stim` with
`npx stim`.

:::

This page is a map of the commands, so you can recognise what your agent runs.
Your agent does not read it. It gets the flags and payloads for your installed
version from `stim <command> --help` and `stim guide <topic>`.

## Normal workflow

<StimTabs
code={`stim doctor
stim start
stim ios                 # or: stim android, or: stim web
stim stop`}
/>

React Native and Expo Debug runs need a dev server, and `ios` or `android`
starts one when none runs. Release builds and native Xcode or Gradle apps run
without Metro.

When [Stim Desktop](./desktop.md) is installed, `worktree warm`, `start`, `ios`,
`android` and `web` print an `Open in Stim` link. Your agent shares it with you
once when it starts work in a workspace.

## Named device slots

`ios`, `android`, `device lock`, `device unlock`, `logs` and `stop` take
`--slot <name>` to run a second device in the same workspace. `status` lists
every slot. See [devices](./owned-devices.md) for an agent prompt.

## Check the setup

### `doctor`

```bash
stim doctor
stim doctor --platform ios
stim doctor --fix
```

Reports what can make builds slow or broken: missing or stale dependencies,
CocoaPods state, cache conflicts, device capacity, remote machine problems. It
changes nothing unless you pass `--fix`. Doctor, `worktree warm`, `start`,
`ios` and `android` run project code, such as the project's config files.
When the checkout has a `.claude/` folder, or doctor runs inside Claude Code,
it also reports whether Claude Code creates worktrees through Stim, and
`--fix` in a terminal offers to install the hooks that make it do so. See
[worktrees](./worktrees.md#claude-code-worktrees).

### `guide`

```bash
stim guide
stim guide lifecycle builds
stim guide errors
```

Prints reference text that matches the installed Stim. This is what agents
read. A refusal prints its own remedy, and names `stim guide errors <name>`
when the fix is too long for one. The same text is on the
[troubleshooting page](./troubleshooting.md).

## Run the app

### `start`

```bash
stim start
stim start --reset-cache
```

Starts this workspace's dev server on its reserved port and waits until it
answers as this project's. A healthy server is reused. `--reset-cache` clears
this app's Metro caches, which makes other worktrees of the same app rebuild
their transforms too. See `stim guide metro`.

### `ios`

```bash
stim ios
stim ios --device
stim ios --eas-profile development
stim ios --remote my-mac
```

Builds the app or restores it from the cache, boots this workspace's owned
simulator, installs, launches and checks the launch. Useful options:

- `--device [udid]` runs on a connected iPhone. Stim leases the phone for the
  run and never creates, boots or deletes hardware.
- `--eas-profile <name>` downloads a matching
  [EAS development build](./eas-builds.md) instead of compiling.
- `--remote <target>` runs on an approved Mac, on `eas` (an EAS cloud
  simulator) or on `proxy` (a device an existing Agent Device daemon serves). An EAS
  Simulator session can be billable while it runs; `stim stop` ends it.
- `--remote-build <value>` compiles on a [remote machine](./remote-machines.md).
- `--device-type`, `--runtime` and `--configuration` pick the simulator model,
  iOS version and Xcode configuration. `--install-runtime` lets Xcode download
  a missing runtime, typically 8 to 10 GB, and needs 20 GB free.
- `--plan` predicts the next build without building.

Flags: `stim ios --help` and `stim guide lifecycle options`.

#### Native Xcode apps

Run `stim ios` from the directory that holds the `.xcodeproj` or
`.xcworkspace`. No `package.json` is needed. Stim reads either the
`project.pbxproj` file or the JSON `project.xcproj` file that Xcode 27.2
writes; a `project.xcproj` project builds with artifact caching skipped.
With several runnable schemes, Stim picks the shared one with the exact name of the only `.xcodeproj`, when it
runs that project, and otherwise asks for
`--scheme`. Use `--scheme` and `--configuration` when the automatic choice is
wrong. See
`stim guide lifecycle native-ios`.

#### Exact apps

An [Exact](https://github.com/expo/exact) app has `exact.mjs` next to
`app.json`. Stim serves it through the Exact plugin, installed once per
machine:

<StimTabs code="stim plugin add @stim-cli/plugin-exact" />

Until then, `stim ios` and `stim doctor` refuse there and print that command.
A build machine builds the app once its owner adds the same version there (see
[Remote machines](./remote-machines.md#exact-apps-on-the-worker)).

`stim ios` then runs Exact's own build on the owned simulator and launches the
app without Metro. Exact builds in the checkout's `target/`
folder, so Stim keeps no artifact cache for it, and a new worktree's first
build compiles in full. Cleanup can clear `target/` of an idle workspace. Once
every Exact app that links to the same Exact checkout, and that checkout, have
been idle for `idle.dormantDays`, it also deletes the web, Apple and Android
build output under the checkout's `host/`. The checkout itself, its `target/`
and its `node_modules` stay. See
`stim guide lifecycle exact-ios`.

### `android`

```bash
stim android
stim android --device
stim android --variant productionDebug
```

Same flow on this workspace's owned emulator. `--variant` selects the Gradle
variant, `--system-image` and `--device-profile` shape the emulator, and
`--device [serial]` runs on a connected phone. Flags:
`stim android --help` and `stim guide lifecycle options`.

#### Predict the next build

```text
$ stim ios --plan
  plan        ios 1b625d.. -> local cache hit
  expect      ~2.7s (median of 1 hit run)
```

`stim ios --plan` and `stim android --plan` say whether the next run comes from
the cache and how long it should take. They build nothing, boot nothing and
write no Stim state. A native Xcode plan refuses a remote; plan it with
`--remote local`. See `stim guide facts plan`.

### `web`

```bash
stim web
stim web --headed
```

Opens the workspace's page in a Stim-owned headless Chrome and captures its
console, errors and failed requests in `stim logs`. See
[web](./web.md).

### `macos`

```bash
stim macos
```

Builds and launches an owned Swift Package macOS Debug app. See
[macOS](./macos.md).

### `windows`

```bash
stim windows --plan --json
stim windows --configuration Release
stim windows --remote win --remote-build win
```

Builds and runs a .NET, Cargo or custom Windows desktop app. Use
[Windows workers](./remote-machines.md#windows-worker) from macOS, Linux or
Windows. `stim status` reports the host, `stim logs` reads app output and
`stim stop` ends the owned process tree.

Stim Desktop can preview a Windows build and run it with the project's
configured host and build placement. Desktop and Mobile show app status,
build history, logs and a live preview of the running app. Open the Windows
card in Desktop and choose **Control** to click, drag, scroll and type.
Use the window menu to select another window of the same app or follow its
front window. A paired Desktop needs control access. Mobile is view only.

The Windows host captures the visible client area of the launched process.
Restore minimized windows and keep the app and Stim in the same desktop
session. Apps that require an active display or raw input may not render or
respond in a headless or disconnected Remote Desktop session. Windows
previews are live only, with no recording or replay.

### `linux`

```bash
stim linux
stim linux --configuration Release
stim linux --plan --json
stim linux --remote ubuntu --remote-build ubuntu
stim linux --remote auto --remote-build auto
```

Builds, stages, and launches an owned Linux desktop app (Cargo, Meson, CMake, or
explicit `linux.buildCommand` and `linux.executable` in `.stim.json`) under a
per-workspace POSIX process-group supervisor. Choose a [Linux worker](./remote-machines.md#linux-worker)
for the build with `--remote-build` and for the app with `--remote`. Set
`linux.remoteBuild` and `linux.remote` for project defaults. Use `stim status`
to check the host, `stim logs --source client` for app output and `stim stop`
to end the session before changing hosts.

Stim Desktop can preview the Linux build configuration and placement, build and
run the app, and stop the workspace. Desktop and Mobile show the app's status,
host, build history, logs and live preview. Choose **Control** in Desktop to
click, scroll, type or switch between the app's windows. A paired Desktop
needs control access. Mobile is read-only. Linux windows have no recording
or replay. See [Linux worker setup](./remote-machines.md#linux-apps) for X11
and build requirements.

### `reload`

```bash
stim reload
```

Reloads the JavaScript in the live app, or the owned Chrome page. Use it when an
error screen stays up after a fix, not after every edit. It never restarts the
app.

### `revive`

```bash
stim revive
```

Resumes a workspace after an idle stop, or relaunches an installed Release or
native app. It uses the recorded owned device and never builds. Use it when the
app shows "could not connect" or a blank screen after a pause.

### `agent-device`

```bash
stim agent-device open com.example.app
stim agent-device snapshot
```

Runs [agent-device](https://github.com/callstack/agent-device) on this
workspace's device, so your agent never passes device ids. Stim revives an idle
workspace first and shows each action to Stim Desktop and phone viewers. The
arguments are agent-device's own. It drives local and hosted iOS simulators,
Android emulators, macOS apps (`stim macos`, setting
`AGENT_DEVICE_MACOS_APP_BACKEND=native`, `--surface app` on `open`, and isolated bundle ID
scoping automatically), and the page in the owned Chrome of `stim web` (with
`--platform web`, or without it when the workspace has no iOS, Android or macOS
device; see [Web in an owned Chrome](./web.md#drive-the-page)). On Stim-hosted
sessions (`--remote <machine>`), commands mirror directly over the authenticated
`device-host` RPC connection without requiring a local `agent-device` binary on
the client, transferring screenshots and recordings back inline.
When a single-action command such as `snapshot` or `press` finds no
agent-device session on the workspace's simulator, emulator, macOS app or hosted
session, Stim opens the app it last launched there and runs the command once
more. On a local simulator or emulator it does this only while that app is still
running. After `--remote eas`, it drives the recorded
EAS Simulator session with its own remote config; Stim fetches the EAS token
from eas-cli for each call and passes it only in the child environment.

To use a project dependency, check this into the app's `.stim.json`:

```json
{ "agentDeviceBin": "node_modules/.bin/agent-device" }
```

Relative paths start in the directory containing that file, even when you run
Stim from a subdirectory. A workspace setting overrides the committed path.
If the selected file is missing or cannot run, fix or unset `agentDeviceBin`.
A hosted session on another machine always uses that host's install.

`STIM_AGENT_DEVICE_BIN` overrides both settings. When neither is set, or when
the environment variable names a missing file, Stim tries `~/.local/bin`,
`/opt/homebrew/bin` and `/usr/local/bin` in order. An existing but unusable
environment path makes `stim agent-device` refuse. It never searches `PATH`.

In a workspace whose package manager hoists dependencies, use the path where it
installed the binary, often the repository root. Yarn Plug'n'Play has no
`node_modules/.bin`, so use a linker that creates it. A pnpm `.bin` entry is a
shell script that runs agent-device with the `node` on `PATH`, which must be a
Node version agent-device supports. On Windows, a `.bin` entry can be a `.cmd`
file, and Stim refuses to pass an argument that contains a double quote or a
line break to one. Point the setting at the package's JavaScript entry instead,
`node_modules/agent-device/bin/agent-device.mjs`, which Stim runs with its own
Node. EAS, proxy and DeviceRouter launches, status, doctor and session cleanup
also use the configured path. These lookups can try `PATH` as a last resort
unless `agentDeviceBin` selected the executable.

### `argent`

```bash
stim argent describe
stim argent gesture-tap --x 0.5 --y 0.5
stim argent screenshot --out ./screen.png --platform android
```

Runs an [Argent](https://github.com/software-mansion/argent) device tool on this
workspace's local or Stim-hosted iOS simulator, Android emulator, or leased
physical device, so your agent never passes device IDs. Pass `<tool> [flags...]`
(or `run <tool> [flags...]`); use `--platform ios|android` when a slot holds
both, and `--slot <name>` for a named slot. On local devices, Stim revives an
idle-stopped workspace first, injects `--udid` and `ARGENT_UDID`, passes
Argent's stdout and exit code through untouched so `--json` stays parseable,
publishes live presence (with normalized tap and swipe gestures), and records
`agent_action` or `agent_failed` entries with durations in
`stim logs --source agent`. On Stim-hosted iOS and Android sessions
(`--remote <machine>`), commands mirror directly over the authenticated
`device-host` RPC connection without requiring a local `argent` binary on the
client, returning captured screenshots and recordings inline.

For local runs, `stim argent` resolves a project-local `node_modules/.bin/argent`
first (walking up from the workspace root), then `argent` on `PATH`. It refuses
with `STIM_BAD_ARG` foreign device IDs, linked remote tool-servers
(`ARGENT_TOOLS_URL` or `argent link`), lifecycle and host-wide tools
(`boot-device`, `stop-all-simulator-servers`, `stop-metro`, `update-argent`,
`list-devices`), and non-device tools such as Metro, debugger, profiler, network
and flow tools. EAS Simulator sessions (`--remote eas`), web pages
(`stim agent-device --platform web`) and macOS apps keep `agent-device`.

## Logs and status

### `logs`

```bash
stim logs --errors
stim logs --since 10m --source device
stim logs --follow
```

Queries the workspace's merged timeline: Metro, the app, the device, builds,
agent actions and maintenance. `--errors` shows errors since the last launch or
bundle. An empty result is a success. See `stim guide logs`.

### `status`

```bash
stim status
stim status --watch
stim status --current
```

Shows every Stim environment on this machine: worktrees, ports, devices, dev
servers, builds, leases, capacity and free disk. Each linked worktree shows its
git state, such as `git: 2 changed, 1 untracked, ahead 3`. The workspace you
run it from is marked with `*`, and with `current: true` in `--json`.
`--current` shows only that workspace beside the machine-wide sections, and
refuses outside a registered workspace. `--json` may come from stimd's
snapshot. Its age is the `ageMs` field, and `--fresh` makes stimd read the
state first. If `STIM_AGENT_DEVICE_BIN` differs between the caller and stimd,
including when only one has it set, the caller reads status itself. See
`stim guide facts status`.

### `stats`

```bash
stim stats
stim stats --since 7d
```

Shows how many `ios` and `android` runs this project and this machine recorded,
how many hit the build cache, and an estimate of the time saved.

`--since 7d`, `--since 30d` or `--since 2026-12-01` instead shows the native
builds of every platform from that local day on: hits, misses, cache bypasses,
time saved, where they were built and, when recorded, compiler-cache counts.
Stim keeps a year of builds per day in `~/.stim/builds/daily.json`. See
`stim guide facts stats`.

## Devices

### `device screenshot`, `click`, `type`, `key` and `scroll`

```bash
stim device screenshot --platform windows --json
stim device screenshot screen.jpg --platform ios --slot tablet
stim device click 160 90 --button left --double --platform windows
stim device type "Project notes" --platform windows
stim device key a --modifiers control,shift --platform windows
stim device scroll 240 180 --dx 0 --dy -120 --platform windows
```

Run these commands in the app directory. Each accepts `--json`, `--platform`
and `--slot`. Choose a platform when the slot has multiple targets. The
default slot is `default`. Stim uses the running workspace's owned simulator,
emulator, Chrome page or desktop window, including sessions on approved
Stim hosts. It excludes physical phones and EAS Simulator.

On [APKSim](./owned-devices.md#experimental-android-apksim), use
`stim device screenshot screen.png --platform android`. It saves a PNG and
supports taps, double taps with `--double`, scrolling, keys and Unicode text in a focused editor.
A scroll can reach the app without moving a list at its boundary.
If the app stopped, run `stim revive`.

On other targets, `screenshot [path]` writes a JPEG and reports its path, width, height and
format. Omit the path for a temporary `.jpg`. Use the image's pixels from the
top left for `click <x> <y>` and `scroll <x> <y>`. Capture again after a
resize or rotation. Click defaults to a left click or tap. Windows and macOS
also support `--button right`, `--button middle` and scrolling. Pass both
scroll deltas in pixels, each between -1000 and 1000.

`type <text>` accepts up to 256 UTF-16 units, with ASCII only on simulators
and emulators. `key <key>` takes a lowercase letter, digit, arrow direction,
`escape`, `tab`, `return` or `backspace`. Combine `command`, `control`, `shift`
and `option` in a comma-separated list. Web supports screenshot, click and
type only. Input holds control for one command and never requests takeover.

### `device lock` and `device unlock`

```bash
stim device lock ios
stim device lock android --for 30m
stim device unlock
```

Leases a connected phone, or this workspace's own simulator or emulator, to
this workspace, so another workspace's `--device`
run waits instead of installing over it. `--for` runs from `10s` to `30m` and
defaults to `5m`. A `--device` run takes its own lease, so `lock` is for holding
a phone across runs, such as a device-tool session. See
`stim guide lifecycle lease`.

### `device location`, `permission`, `push` and `network`

```bash
stim device location ios --set 45.5,-73.6
stim device permission ios grant photos
stim device push ios --payload '{"aps":{"alert":"Hello"}}'
stim device network android off
```

Change this workspace's own simulator or emulator without looking up its id.
They refuse on a phone, a hosted device or a device Stim does not own. Changing
a permission can terminate the running app. APKSim only supports
`stim device location android --set 45.5,-73.6` among these tools. See `stim guide lifecycle tools`.

### `device provision`

```bash
stim device provision ios
```

Registers a connected iPhone with the project's Apple Developer team and
creates or refreshes its development profile, which `stim ios --device` needs
the first time. It is the only Stim command that changes your developer
account. It prints what it will change and asks `[y/N]`; without a terminal it
refuses unless you pass `--yes`. Agents run it only when you ask:

```text
My iPhone is connected but stim ios --device fails on signing. Run stim device provision ios without --yes, show me what it would change, and wait for me to confirm.
```

It signs in with the Apple ID in Xcode > Settings > Accounts, or with an App
Store Connect API key set in `ios.appStoreConnectKeyPath`,
`ios.appStoreConnectKeyId` and `ios.appStoreConnectIssuerId`. Stim passes the
key path to xcodebuild and never reads the key. See
`stim guide lifecycle devices`.

## Stop and clean up

### `stop`

```bash
stim stop
stim stop --slot tablet
```

Stops the dev server and log collectors, shuts down the owned devices, closes
the owned Chrome, quits the macOS app, ends web shares and an owned remote or
EAS session, releases phone leases and frees the port. It never deletes a local
device: the next run reuses it. On another Mac, a hosted simulator or emulator
is parked with its apps kept until reuse, or deleted when that Mac parks none,
the session is unhealthy or parking fails; a hosted macOS session's app data is
deleted there. An owned iOS simulator can stay
booted for `pool.bootedGraceMinutes` when memory allows. A `stop` during a
build interrupts that build. On a phone, stopping the log collector closes the
app; Stim never uninstalls it.

### `worktree add`

```bash
stim worktree add -b <branch> <path> [<commit-ish>]
stim worktree add <path> [<commit-ish>]
stim worktree add --refresh -b <branch> <path> [<commit-ish>]
```

Creates a linked worktree and warms it. It takes three arguments of
`git worktree add` and no other option of it: the path, an optional
`-b <branch>` to create, and the commit to start at. Stim runs `git worktree add` with them from the current
directory, so the result is an ordinary Git worktree.

On macOS and Linux, when the new path is on the source checkout's volume and
its file system clones (APFS, btrfs or XFS),
Stim clones the source checkout instead of checking files out, tracked and
ignored files together, and Git then rewrites only the tracked files that
differ from the commit. The worktree shares its disk blocks with the source
checkout until a file changes. Uncommitted edits, staged changes and untracked
files in the source checkout do not come along. Anywhere else, or when the
clone fails, Git creates the worktree and Stim warms it as `worktree warm`
does. The files are the same either way, and the command prints which way it
took and why: `unsupported` for a file system that cannot clone, such as
ext4, `cross-device` for another volume, or `failed` with the error. On
Windows Git always creates the worktree, and the warm clones the ignored
folders on ReFS or a Dev Drive ([#6554](https://github.com/appandflow/stim/issues/6554)).

`--refresh` first fast-forwards the source checkout and reinstalls
dependencies when its lockfiles moved, as `worktree warm --refresh` does, with
the same refusals. A refusal creates no worktree. With no commit-ish, the
worktree starts at the refreshed source checkout's `HEAD`, even when you run
the command from another worktree. See [worktrees](./worktrees.md).

### `worktree warm`

```bash
stim worktree warm
stim worktree warm --refresh
```

Copies missing ignored files, such as `node_modules`, native build output and
`.env` files, from the source checkout into a linked worktree that `stim worktree add` did
not create, such as one an agent harness made. Existing
entries stay untouched, and an entry the new branch does not ignore is left
out. `--refresh` first fast-forwards the source checkout and reinstalls
dependencies when its lockfiles moved. Let warm finish before
anything else writes to the worktree. See [worktrees](./worktrees.md).

### `worktree remove`

```bash
stim worktree remove
stim worktree remove --force
```

Reclaims the workspace's port, build output and owned devices, runs each
service's `teardown` and archives the logs, then removes the linked worktree
when that is safe. Owned devices are parked, or deleted at critical disk
pressure, with parking set to `0`, or when parking fails. Git-ignored files
such as `.env` go with the worktree. It reports some that differ from the
source checkout, best effort, so copy out the ones you need first. It refuses when the worktree has
uncommitted, untracked or unpushed work; `--force` discards that work. A
worktree locked with `git worktree lock` is kept even with `--force`. In the source checkout it
reclaims the environment and keeps the files. Git branches with commits of
their own stay. On Windows it refuses when run from inside the worktree,
because Windows cannot delete a working directory; run it from the parent
folder with the worktree path.

### `worktree list`

```bash
stim worktree list
stim worktree list --all
stim worktree list --refresh
```

Lists linked worktrees by real size, with branch, idle age and whether cleanup
would remove each. It deletes nothing. It prints the sizes it already has and
measures missing or stale ones after it returns, so a worktree without a size
shows `measuring` and an old size shows its age until the next run. A size is
stale after an hour, or sooner once a build creates or empties a build output
folder such as `target/` or `.build`. Stale sizes still count in the totals;
the summary line says how many there are and how old the oldest is.
`--refresh` measures them before printing instead, within the same time budget
of about two minutes; a size it cannot measure in time keeps its age.

### `gc`

```bash
stim gc --dry-run
stim gc --dry-run --refresh
stim gc
stim gc --pressure critical --dry-run
```

Runs one automatic maintenance pass now and deletes what it finds: build
outputs and caches over their caps, orphaned devices and records of removed
projects, old archives, finished worktrees past their grace period, and the
regenerable files of idle workspaces, `node_modules` and `ios/Pods` included.
Edits made inside them are deleted too, so keep library fixes as committed
patches. Preview with `--dry-run` first. A dry run answers from the report
`stimd` keeps fresh, the one Stim Desktop shows, and prints its age. At
normal pressure, while `daemon.mode` is on, it also lists the workspaces idle past `idle.minutes` whose
dev server and devices the next daemon tick stops; their build outputs stay;
`--refresh` measures again now in its own process, which can take minutes on
a machine with many checkouts. `stim gc` itself always reads what it deletes
fresh.
It plans the same work whichever directory you run it from. A pnpm patch
edit folder or a Solana keypair is copied to `$STIM_HOME/rescued` before its
folder goes, kept 30 days and listed by `gc`. `--pressure high` or `critical`
deletes more; `critical` empties every shared cache Stim registered and cleans
other tools' caches. If the volume is still critical, it can also remove
large dependency trees in idle linked worktrees, then in idle main checkouts.

`gc` never touches a workspace that is building, driven, leased, hosted or
pinned with `maintenance.keep`, unpushed work, or a simulator or emulator you
created. A finished worktree past its grace period is removed even with
uncommitted changes, after they are archived; pin it with `maintenance.keep`
or `git worktree lock` to keep it. [How cleanup works](./maintenance.md) lists
what runs automatically, and the agent reads `stim guide cleanup gc`.

## Servers, ports and tests

### `services`

```bash
stim services
stim services start
stim services stop
```

Starts, stops and lists the databases, API servers and workers the project
declares in its `services` setting, each on its own ports. `stop` keeps their
data. See [workspace services](./dev-server-and-logs.md#workspace-services).

### `ports`

```bash
stim ports get api
stim ports reverse api
stim ports stop api --dry-run
```

Reserves ports 8900 to 8999 for web or API servers Stim does not run. `get`
prints the port number. `reverse` makes a server on this machine reachable from
the workspace's emulator or Android phone. `stop` kills the listener on a named
port, including a process outside the workspace, so preview with `--dry-run`.
See `stim guide ports`.

### `share`

```bash
stim share ios
stim share ios --control
stim share stop
```

Gives anyone a public web link to watch the running app, and with `--control`
to tap and type in it. The link is public on the internet, through Tailscale
Funnel or your own reverse proxy (`share.exposure`), and protected by a generated password unless you pass `--no-password`.
A share expires after 60 minutes by default, at most 480, and ends with
`stim share stop` or `stim stop`. See [share](./share.md) for the security
model.

### `build`

```bash
stim build rust -- --release
stim build -- ./scripts/build-framework.sh
stim build --no-wait -- swift build
stim build --remote mini rust
```

Runs a build that launches no app under a machine-wide build slot, so parallel
agents queue instead of compiling at once. App builds take the same slots, and
[`concurrency.maxBuilds`](./settings.md) sets how many there are. `rust` runs
`cargo build` from the nearest `Cargo.toml`, with the arguments after `--`.
Without a kind, the words after `--` are the command.

A build that finds every slot taken waits its turn, up to 90 minutes or as long
as `--wait <seconds>` says; `--no-wait` refuses at once. Stim sets
`CARGO_BUILD_JOBS` to a share of the cores and uses `sccache` when neither is
already set. The output and the exit status are the command's own, and Ctrl-C
stops every process it started.

`--remote <machine>` runs the build on a [paired machine](./remote-machines.md)
that approved test runs, under one of its build slots. `remote-only` picks a
machine from `remote.machines`, and `remote` also runs the build here when none
takes it. The repository is synced there without gitignored files, and what the
build writes stays there: use it to check that something compiles, not to get the
product.

### `test`

```bash
stim test
stim test js -- src/cart.test.ts
stim test rust -- -p my-crate
stim test macos -- --filter KitTests
stim test -- cargo nextest run
stim test --list
stim test --remote local
```

Runs the project's tests under a machine-wide test slot, so parallel agents
queue instead of each starting one worker per core. Plain `stim test` runs
`js` (the package's `test` script) then `rust` (`cargo nextest run` when
`.config/nextest.toml` exists and `cargo-nextest` is on `PATH`, else `cargo test`,
from the nearest `Cargo.toml`), when detected. Plain runs skip `rust` if the test script already invokes Cargo, or if `cargo`
is missing locally while another detected kind can run; on a Rust-only project
or when `rust` is named explicitly, missing local `cargo` fails with
`STIM_BAD_ARG`. Named kinds run in the order given. A failure
does not stop later kinds, and the first failure determines the exit status.

`macos` runs when the nearest `Package.swift`, in the current directory or
above, declares a `.testTarget(`; run it from the package directory, since
Stim does not look into subdirectories. It runs `swift build --build-tests
--jobs <n>` under a build slot, then `swift test` under a test slot, adding `--parallel --num-workers <n>` unless a test imports Swift
Testing, which runs in parallel on its own. Arguments after `--` go to `swift
test`, so the last command is the one you would run by hand: after the build
step its own build is a no-op, and a flag that changes the build, such as
`-Xswiftc -warnings-as-errors`, recompiles under the test slot. To pin the project's own flags, set
`test.macos.command`, which runs as one command under a test slot:

```bash
stim settings set --scope committed test.macos.command '["swift","test","-Xswiftc","-warnings-as-errors","--no-parallel"]'
```

To a `swift test` command Stim still adds `--jobs <n>` and workers unless the
command sets them. The `macos` kind always runs on this machine.

Stim sizes Cargo compilation and test threads for `cargo test` (via
`CARGO_BUILD_JOBS` and `RUST_TEST_THREADS`, leaving arguments intact for custom
harnesses) and `cargo nextest run` (via `CARGO_BUILD_JOBS` and
`--test-threads`). It respects existing jobs and thread settings in the
command, environment, Cargo config or `.config/nextest.toml`. When `sccache` is
on `PATH` and neither the environment nor Cargo config sets a wrapper (and
incremental compilation is not requested without `SCCACHE_ALLOW_INCREMENTAL`),
Stim wraps Rust compilation with `sccache` backed by `$STIM_HOME/cache/sccache.noindex`
unless custom `SCCACHE_*` storage or `SCCACHE_CONF` is configured. If the running
daemon's storage does not match, Stim runs Cargo without adding a wrapper. Set
`RUSTC_WRAPPER=""`, `build.rustc-wrapper`, or `SCCACHE_NO_DAEMON=1` to opt out.
Set `SCCACHE_CACHE_PROC_MACROS=0` to stop it caching procedural macros.

Worktrees share the crates of dependencies, not the workspace's own.

When this machine is loaded, or when a detected kind is unavailable locally
(such as `rust` without `cargo` on `PATH`), an `auto` run first asks a paired
worker that approved test runs before falling back locally. `--remote` or the
`test.remote` setting picks the placement, as described in [remote machines](./remote-machines.md#test-approval).

### `ci`

```bash
stim ci build --platform ios
stim ci run --platform ios -- npm run e2e
```

`ci build` is the only step that compiles. `ci run` installs the last matching
build, runs the command after `--` and stops the app. See
[continuous integration](./ci.md).

## Settings and remote machines

### `settings`

```bash
stim settings
stim settings get ios.deviceType
stim settings set ios.deviceType "iPhone 17 Pro" --scope workspace
stim settings unset ios.deviceType --scope workspace
stim settings set concurrency.maxBuilds 2 --remote my-mac
stim settings unset concurrency.maxBuilds --remote my-mac
```

Lists every setting with its effective value and the layer it comes from, or
changes one layer: `machine`, `workspace`, `repo` or `committed` (the app's
`.stim.json`). `--remote <machine>` writes the machine layer of a
`remote.machines` entry that approved this machine with `stim setup --settings`;
see [settings approval](./remote-machines.md#settings-approval). See the
[settings reference](./settings.md).

### `remote`

```bash
stim remote add my-mac
stim remote list
stim remote remove my-mac
```

Manages the remote machines this machine builds on and runs devices on. `add`
asks the machine for approval and prints a `stim setup` command that a person
on that machine runs. `remove` forgets the machine here; the remote machine
keeps its approval until someone there runs the `stim pairings revoke`
command `remove` prints. `update` updates an approved worker's Stim. See
[remote machines](./remote-machines.md).

### `stim setup` {/* #stim-setup */}

A person on the worker machine runs `stim setup` to approve build, device-host
or test access (`--build`, `--device-host`, `--test`) for the machine that holds
one setup ticket, until one expiry. Each grant asks Y/n. Agents never run setup
or approve requests. Setup never enables Funnel and never changes macOS
permission settings. Stim Desktop's Add Machine flow, `stim remote add` and
`stim doctor --fix` print the command:

<Tabs groupId="stim-invocation" defaultValue="global">
<TabItem value="global" label="Global">

```bash
STIM_SETUP_TICKET=<ticket> stim setup --expires <ISO-time> --build --device-host
```

</TabItem>
<TabItem value="npx" label="npx">

```bash
STIM_SETUP_TICKET=<ticket> npx --yes stim setup --expires <ISO-time> --build --device-host
```

</TabItem>
</Tabs>

### `serve`, `pair` and `pairings`

```bash
stim pair
stim pairings list
stim pairings revoke <id>
```

`serve` runs stim-server, which serves paired phones, Stim Desktop on other
Macs and approved clients. `pair` prints a single-use pairing code; `--control`
lets the paired device run actions, not only watch. `pairings` lists, grants,
renames and revokes paired devices, approved clients and hosted sessions, and
`pairings log` lists the actions paired devices ran. See the
[phone app](./phone-app.md) and [remote machines](./remote-machines.md).

### `service`

```bash
stim service install
stim service status
stim service uninstall
```

Installs, checks or removes stim-server as a per-user service that starts at
login. `--serve` adds a tailnet-only Tailscale route.

### `engine`

```bash
stim engine status
stim engine update
stim engine rollback
```

The engine is the one Stim build every copy on the machine runs. `status`
shows it and its previous build, and names a newer release when one is known.
When a build is staged, it names each process that holds the switch and what
that process runs (`stagedWaitsFor` in `--json`; an empty list means nothing
holds it).
`update` moves it to the newest version on its channel, a new major included. `use <version|path>` pins a version or a built checkout, with
`--channel latest|next` to pick a channel. `rollback` runs the previous build,
and `--restore-state` also puts back the state snapshot taken before a newer
build migrated the home. `install` makes this copy the engine and `uninstall`
removes it. Each install, use, update and rollback, and `stim gc`, deletes the
engine versions that are not current, previous, staged, in use, or among the
three builds offload jobs used most recently in the last 24 hours.

### `plugin`

```bash
stim plugin add <package>[@<version>]
stim plugin remove <plugin>
stim plugin update [<plugin>]
stim plugin list
stim plugin test <plugin>
```

`add` installs a project plugin from npm into a folder Stim owns and turns it
on; it takes the full package name, such as `@stim-cli/plugin-godot`, never
the short name. `remove` takes it out, `update` moves installs to the latest
version this Stim can load, `list` shows the plugins Stim loads, and `test`
checks one against the plugin contract. See
[plugins](./programmatic-api.md#plugins).

## Structured output and exit codes

Plain output is for agents and people. Use `--json` when a script parses the
result: it prints one payload on stdout and sends progress to stderr.
Native builds, an acting `gc` and `engine install|use|update` print one
progress line per phase on stderr, with `--json` too.
`logs --json` writes NDJSON, one record per line, and nothing when no record
matches. `status --watch --json` prints one payload per line.

Commands exit 0 on success. A refusal exits nonzero and prints a `STIM_*` code,
a message and a remedy. An empty `logs` result exits 0.

Within Stim 2.x, JSON payloads only gain fields and values; ignore the ones you
do not know. See `stim guide facts payloads` for every field.
