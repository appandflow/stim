---
title: 'Remote machines'
description: 'Build your app or host simulators and emulators on another machine you own'
---

import StimTabs, { StimInstallTabs } from '@site/src/components/StimTabs';
import Tabs from '@theme/Tabs';
import TabItem from '@theme/TabItem';
import PromptBox, { PromptGrid } from '@site/src/components/PromptBox';

Let another machine compile your app or run its simulator when this one is busy.
Your agent keeps working here; Stim sends the build or the device to the worker
and brings the result back.

<PromptGrid>
  <PromptBox
    title="Run on a hosting Mac"
    response={`Ran stim ios --remote build-mac.
Trailhead launched on the hosted iOS simulator on build-mac.
com.appandflow.trailhead · ready · errors clean`}
  >
    {`Run the app on a hosted iOS simulator on build-mac.`}
  </PromptBox>
  <PromptBox
    title="Check the last build"
    response={`The last iOS build compiled on build-mac.
Selected: auto. Placement: this machine was busy; the worker accepted the build.
No local fallback was recorded.`}
  >
    {`Check whether my last iOS build ran on my remote machine, and why or why not.`}
  </PromptBox>
  <PromptBox
    title="Review today's savings"
    response={`build-mac: 3 offloaded builds today; estimated savings 6m against previous local cold builds.
This is an estimate from the retained build history.`}
  >
    {`Show how much time my remote machine saved today.`}
  </PromptBox>
</PromptGrid>

Setup and approval are yours to do: a person at the worker approves each machine
that may use it.

## What a worker can do

| Worker         | Builds                                                                                                 | Hosts devices                                 |
| -------------- | ------------------------------------------------------------------------------------------------------ | --------------------------------------------- |
| Mac            | iOS simulator Debug and Release, Exact iOS, Android debug and release, macOS SwiftPM Debug and Release | iOS simulators, Android emulators, macOS apps |
| Linux (x86_64) | Android, Linux                                                                                         | Linux apps                                    |
| Windows        | Android, Windows                                                                                       | Windows apps                                  |

Physical-device builds, EAS and proxy runs, Android CAS compiler-cache builds,
and runs with artifact caching turned off always build here. A machine without
Xcode, such as Linux, can still run
`stim ios --configuration Release --remote-build <mac>`.

## Use the Desktop wizard

1. In Stim Desktop, open **Settings > Connections > This machine uses > Add… > Build or Run Simulators There…**.
2. Choose an online Tailscale peer. Select **Builds**, **Hosted simulators**, or both. For Linux apps, use the [CLI setup](#linux-worker) to request hosting.
3. Copy the setup command. A person at the worker runs it in Terminal and approves each capability.
4. Review **Tools**, choose where new builds and devices run, then try the sample build.

When the wizard shows a key to confirm, compare it with the key printed on the
worker before you accept.

### Approve in Stim Desktop on the worker

On a worker Mac that runs Desktop's own server, you can approve there instead:
**Settings > Connections > Using this machine > Add… > Machine to Build or Run
Simulators Here**. Paste the setup command and choose **Allow** for each grant.
A standalone service, or a command with options such as `--port` or `--yes`,
still needs the worker's Terminal.

## CLI equivalent

On the machine that wants to use the worker:

<StimTabs code={`stim remote add build-mac`} />

It prints a `stim setup` command with a one-time ticket. Run it on the worker:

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

Setup asks Y/n for each capability, installs the server as a per-user service,
and creates a private tailnet-only route. Then finish the connection here:

<StimTabs code={`stim remote list
stim doctor        # in an app directory: can this worker build this app?`} />

- The ticket is a credential. The first machine to spend it gets the approval,
  so copy the command only to the worker. It expires within two hours.
- Setup's `--yes` approves without the Y/n questions. Only a person on the
  worker should make that call. The `--yes` after `npx` is npx's own and skips
  nothing.
- `stim remote add` keeps the machines already in `remote.machines`. Add
  `:<port>` when the route does not use 7443.
- `stim remote update <machine>` updates an approved worker to the newest
  compatible Stim release on its channel. `--to <version>` installs exactly
  that published release instead, such as the version this machine runs.
- `stim remote update <machine> --name "Office Mini"` only renames the machine
  here. `stim remote list`, Stim Desktop and the phone app show the name, and
  `--name ""` goes back to the name the machine reports. Commands and
  `--remote` still take the entry, such as `<machine>`. In Stim Desktop, use
  **Rename…** on the machine's page under Settings > Connections.

Without a ticket yet, install the server on the worker first with
`stim service install --serve`, then run `stim remote add` here.

## Choose where to build and run

Builds and devices can go to different machines. `--remote-build` picks where to
compile; `--remote` picks where the device runs. A cache hit skips compilation.

<StimTabs
code={`stim ios --remote-build build-mac
stim ios --remote run-mac
stim android --remote run-mac`}
/>

| Value          | Placement                                                         |
| -------------- | ----------------------------------------------------------------- |
| `local`        | This machine only.                                                |
| `auto`         | This machine first; remote machines when it is full or busy.      |
| `remote`       | Remote machines first; this machine when none takes it.           |
| `remote-only`  | Remote machines only. A device run can wait for a host with room. |
| A machine name | Exactly that machine.                                             |

Builds default to `remote.build=auto`. Devices and macOS apps run here unless
you set `ios.remote`, `android.remote` or `macos.remote`, or pass `--remote`.
A build goes first to a machine that holds the exact finished app, then to one
using this checkout, then one that built it for the platform, then one with
the checkout on disk, then one with its dependencies or another
checkout of the project. `remote.machines` order breaks ties. A device or macOS
app goes first to the machine that `--remote-build`, `STIM_REMOTE_BUILD` or
`remote.build` names, then to the others in `remote.machines` order. Stop a
running device before you switch its host.

### Automatic machine pools

**Builds enabled** and **Simulators enabled** in **Settings > Connections > This
machine uses** take a machine out of automatic placement without unpairing it.
The same lists are the `remote.buildPoolDisabled` and `remote.devicePoolDisabled`
settings, where `local` means this machine. A named machine bypasses them.

### Automatic device placement

With `--remote auto`, a device runs here while this machine has a free device
slot and normal memory, disk and load. Otherwise Stim asks each approved host
and takes the first with room in that order. If none has room, the run waits in
the local queue.

`remote.easFallback` can send that run to an EAS Simulator instead. EAS Simulator
is billed, so it defaults to `false`. The session bills until `stim stop` or
`remote.easMaxDurationMinutes` (30 by default).

<PromptBox
title="Turn on EAS fallback"
response={`remote.easFallback bills an EAS Simulator session whenever this Mac is at its device cap.
To enable it: stim settings set remote.easFallback true --scope machine`}

>

{`This Mac is often at its simulator cap. Explain what remote.easFallback costs and give me the stim settings command to enable it; I will run it myself. Once it is on, run the app with stim ios --remote auto, report the placement line, and stop this workspace when finished so the EAS Simulator session ends.`}
</PromptBox>

## Hosted devices

A hosted simulator or emulator belongs to your workspace. `stim stop` ends it,
and `stim status` shows the host. Debug runs keep Metro on this machine; the
host never connects back to it.

### Run Android on a hosting Mac

<StimTabs
code={`stim android --remote run-mac --device-profile pixel_7
stim stop`}
/>

The worker uses its installed device profiles and system images.

### Reverse ports on hosted devices

`stim ports reverse <label|port>` lets an app on a hosted device reach a server
on your machine at the same `localhost:<port>`. This works from a sandbox that
accepts no inbound connections. Any process on the host Mac can reach a
reversed port while the session lasts, so reverse only servers you would let
that Mac's users reach.

### Hosted parking and restart

After `stim stop`, a host can park a healthy device and reuse it for the same
client, with its app data cleared. The host's `pool.iosParkedMax` and
`pool.androidParkedMax` (3 each) cap parking; `0` turns it off. A device the host does not park, because parking is off, the
session is unhealthy or parking fails, is deleted. A replacement install
deletes the session's earlier stored app copies. A session whose state is unknown gets up to 5 stop attempts,
then the host keeps the device and releases its claim.

### Hosted sessions stop when they are idle

Client and host each apply their own `maintenance.idleStopHours` (6 by default,
`0` turns it off).

## Permissions

| Approval      | What it allows                                                                                                                |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `build`       | Compiling the requesting machine's project as the worker's user.                                                              |
| `device-host` | Running the client's app on its own hosted simulator, emulator, macOS app or Windows app. Desktop apps run without a sandbox. |
| `read`        | Viewing workspaces, logs and device screens, including workspace text diffs.                                                  |
| `control`     | Device input, clipboard reads and Reload/Stop for a paired viewer.                                                            |
| `test`        | A separate record that can authorize managed worker updates.                                                                  |
| `settings`    | Writing the worker's machine settings, except gate and sensitive ones.                                                        |

Each approval is separate. Pairing a phone or a viewer never grants `build`,
`device-host`, `test` or `settings`.

For hosting, setup asks for macOS screen recording and device control
permissions on the worker. Without screen recording you cannot view the device;
without device control you cannot drive it. Setup never changes those settings
itself.

### Test approval

A person on the worker records a test approval with `stim setup --test`, in a
terminal: add `--test` to the `stim setup` command that `stim remote add`
prints, before running it. A worker may approve `--test` alone; `stim remote
list` then still shows its build and device-host access as pending. A machine
paired without it has no command yet that asks for test access afterwards. Approve it only for your own machines: the
approved machine may then run any command as the worker user without a sandbox.
macOS, Linux and Windows workers may approve it.

With it, `stim test` sends a run to the worker when the approved machine is
loaded (every test slot is taken, or its load per core is at or above
`server.maxLoadPerCore`) or cannot run a detected kind locally (such as `rust`
without `cargo` on `PATH`). `--remote`, or the `test.remote` setting, picks the
placement: `local`, `auto` (the default), `remote`, `remote-only` or a machine name. The worker syncs
tracked and untracked files, never gitignored ones such as build output or
`.env`, installs the lockfile's dependencies, and runs the whole command under
one of its own test slots. With `remote-only` or a machine name, a run that finds
every slot there busy waits its turn, up to 90 minutes or as long as `--wait`
says; `--no-wait` refuses at once. Output and exit status come back as if the
command ran here. Run a suite that reads build output or other ignored files with
`--remote local`.

[`stim build --remote`](./commands.md#build) uses the same approval and sync, and
takes one of the worker's build slots.

### Settings approval

`stim settings set --remote <worker> <key> <value>` and
`stim settings unset --remote <worker> <key>` change the worker's machine
settings, such as `concurrency.maxBuilds`, from this machine. The first run
prints a `stim setup --settings` command; a person runs it in a terminal on the
worker, then you run the write again. Stim Desktop's paired machine page edits
the same settings when its pairing has control.

The worker refuses gate settings, which decide what other machines may do there,
or name code and folders Stim runs, writes or cleans there
(`server.acceptClientBuilds`, `share.*`, `server.lanAddresses`,
`server.workerRoot`, `remote.machines`, `plugins`, `hosting.agentDriver`,
`caches.buildCache`, `caches.metroCache`, `tempDir`,
`maintenance.managedFolders`, `maintenance.autoDiscover`,
`maintenance.cleanAutoDiscoveredDependencies` and
`optimizations.android.casToolchain`),
sensitive settings and settings that are not machine settings. A settings
approval, like a pairing with control, is full trust in the other machine: it
can change cleanup, retention, recording and disk thresholds there, including
values that make Stim delete archives, recordings or worktrees sooner. It records each
write and refusal in its action log, without the value. A worker whose Stim
predates settings approval refuses; update it with `stim remote update <worker>`.

## Requirements

Install the CLI on each machine:

<StimInstallTabs />

- **iOS builds:** Xcode and the client's simulator runtime on the worker, and
  CocoaPods when the project does not pin it. Automatic placement skips a worker
  that would rewrite `Podfile.lock`, and says so.
- **Android builds:** Java and the Android SDK with accepted licenses. When this
  machine has a JDK, the major versions must match.
- **Node:** a worker uses an installed Node that satisfies the project's pin
  (`.nvmrc`, `.node-version`, `.tool-versions` or Volta). Install one there if
  it has none, for example `brew install node@22`.
- **Hosting:** no CocoaPods or Android tools needed.

`stim doctor` and Desktop's **Tools** step compare both machines.

### Android release variants

`stim android --variant release --remote-build <machine>` builds on the worker.
Apps signed with the template's debug keystore sign there. Custom signing builds
unsigned on the worker, then aligns and signs here with your local keystore and
build-tools.

### Exact apps on the worker

Exact apps build on the worker through the Exact plugin (see below). With
`@stim-cli/plugin-exact` added from npm on your Mac, the worker's owner adds
the same version there with `stim plugin add @stim-cli/plugin-exact@<version>`.
It also needs Exact's
toolchain under the user that runs its Stim service. A worker without the
plugin or the toolchain is skipped, and the placement line names the missing
piece and the command that installs it. See `stim guide lifecycle exact-ios`.

If the app declares JavaScript packages, include the lockfile in Git. The
worker installs from the closest lockfile between the app and the repository
root. It runs the app's pinned Bun for `bun.lock` or `bun.lockb`, pnpm for
`pnpm-lock.yaml` or Yarn for `yarn.lock`, all with `install --frozen-lockfile`.
For `package-lock.json` it runs `npm ci`. If the lockfile is missing or the
install fails and local fallback is disabled, Stim reports `STIM_DEPS_FAILED`.

### Plugin apps on the worker

A project plugin builds its iOS app on the worker when its module declares
`offload`. For a plugin added with `stim plugin add`, the worker's owner adds
the same version there with `stim plugin add <package>@<version>`; the worker
uses that install when its package, version and lockfile integrity match
yours, and never installs a plugin during a build. A worker without it, or with another
version, is skipped with the problem code `plugin` and that command. A
worker whose install of that version has another integrity keeps it, and is
skipped with `npm view <package>@<version> dist.integrity` to compare the
npm registry each machine installs from. Otherwise, when another `plugins`
entry there serves the same project, the command removes that entry first. Each
build runs on its own copy of the install, so the worker's owner can add,
update or remove plugins while builds run. A worker that lacks the plugin's
toolchain is skipped the same way. A plugin loaded from a directory always
builds on this machine.

### Stim versions

A build runs your exact Stim release on the worker, which installs it from npm
the first time. A build from a checkout is accepted only while the worker's
`server.acceptClientBuilds` is `true` (default `false`). A worker older than
this machine is refused with the command to update it. Desktop's **Install This
Mac's Build** only moves a worker forward.

### Worker disk

Builds and tests from one client share one area per checkout. Their approvals
stay separate. Once Stim looks for a worker, it prefers the one running a job
for that checkout. Even on a named
worker, jobs for the checkout wait in arrival order without taking a slot.
Stim prints the job it is waiting for. Press Ctrl-C to cancel the wait.

After a test, the next build restores changed or missing source files and
removes extra files that Git would include. Unchanged files keep their
timestamps. The worker can reuse installed dependencies and ignored output
such as Pods and Cargo targets when they pass the usual build checks.
Removing the checkout asks the worker to drop the shared area immediately.
The worker keeps areas in use. A refusal or no reply within 5 seconds
doesn't block removal. Older workers may refuse test cleanup.

The worker also removes an area when:

- the client's last `build` or `test` approval is revoked;
- the area has been idle for `server.workerAreaMaxAgeDays` days (7 by default, `0` turns it off);
- the volume has under 50 GB free, least recently used first, sparing areas used
  in the last 3 hours.

Under 10 GB free the worker declines builds.

## Linux worker

### Linux apps

Install Node 22.12.0 or later and Tailscale. Run `stim remote add ubuntu` on
the client, replacing `ubuntu` with the worker name. A person on the worker
runs the printed setup command. Approve `build` for compilation and
`device-host` for launching apps. Each grant permits code execution as the
worker user without a sandbox. Only approve trusted clients.

```bash
stim linux --remote ubuntu --remote-build ubuntu
stim linux --remote auto --remote-build auto
stim status --json
stim logs --source client
stim stop
```

The builder needs Cargo, Meson, CMake or the configured build tools on its PATH.
Stim appends `~/.local/bin` and `~/.cargo/bin` when they exist. Tools already on
the worker's PATH keep precedence.
Stim returns the staged directory to the client for local launch on Linux or
delivery to the host. Choose machines with compatible architectures and runtime
libraries. On other operating systems, specify a Linux host or use automatic
hosting. Automatic placement keeps a live app on its recorded host. Run
`stim stop` before switching hosts.

For live previews, run the Stim server and app on the same local X11
`DISPLAY` with Composite and XRes 1.2. Use Xvfb for a headless display.
On Wayland, choose an XWayland backend for the app, such as
`GDK_BACKEND=x11` for GTK. Native Wayland windows are unavailable.

Stim inherits the server's display. It does not start Xvfb or select another
user's display. For example, if a private Xvfb server is running as the worker
user on `:99`, run `systemctl --user edit dev.stim.server.service` and add

```ini
[Service]
Environment=DISPLAY=:99
```

If the display uses a separate authority file, also set
`Environment=XAUTHORITY=/absolute/path/to/file` to its actual path. When the
worker is idle, run `systemctl --user restart dev.stim.server.service` and
launch the app again. Keep Xvfb running for the whole session.

Install the capture helper's build dependencies on the Linux host. On Ubuntu run

```bash
sudo apt install build-essential libx11-dev libxcomposite-dev libxres-dev libjpeg-dev libjson-c-dev
```

Launch the GUI executable directly and keep its window mapped. Stim checks
the window's `_NET_WM_PID` and XRes owner against the launched process.
Separate UI processes and windows containing another client's surfaces are
excluded. Some apps ignore synthetic X11 input. For these apps or native
Wayland, a project launcher can run its own GUI checks on a private display
and report results through `stim logs --source client`.

### Android builds

On Ubuntu 22.04 or 24.04, as
the user that will own the service (not root), run
[`scripts/linux-worker/setup.sh`](https://github.com/appandflow/stim/blob/main/scripts/linux-worker/setup.sh)
from this repository:

```bash
scripts/linux-worker/setup.sh --hostname stim-linux-worker
```

It installs Node, JDK 17, the Android SDK packages, Tailscale (you open the login
URL; it never takes an auth key) and `stim` as a systemd user service. It needs
`sudo` and is safe to rerun, but a rerun restarts the server and stops a build
in progress. Then run `stim remote add stim-linux-worker` on your machine, and
the printed setup command on the Linux machine.

To set it up by hand, install Node 22.12.0 or later with Corepack enabled, JDK
17, the Android SDK and Tailscale, then:

```bash
sudo tailscale set --operator=$USER
sudo loginctl enable-linger $USER
npm install --global stim@latest
stim service install --serve \
  --env JAVA_HOME=/usr/lib/jvm/java-17-openjdk-amd64 \
  --env ANDROID_HOME=$HOME/Android/Sdk
```

Stim does not host emulators on Linux.

## Windows worker

Install Node 22.12.0 or later and Tailscale. For Windows apps, install the
project's .NET SDK, Cargo or custom build tools on the worker's PATH. Run
`stim remote add win` on the client and follow the setup instructions on the
worker. Grant `build` to compile and `device-host` to launch. Hosted apps run
as the Windows user without a sandbox. Only approve clients you trust.

```bash
stim windows --remote win --remote-build win
stim windows --remote auto --remote-build auto
```

The two machines can differ. On Windows you can build remotely and run
locally. On macOS and Linux both steps require Windows workers. Set
`windows.remote` in `.stim.json` to choose a default host. Use `stim stop`
before switching hosts.

The scheduled task installed by `stim setup` can build without a signed-in user.
For window capture, sign in as the worker user. In Task Scheduler, open
`Stim\dev.stim.server`, select **Run only when user is logged on**, and restart
the task when the worker is idle. Relaunch the app and stay signed in. A task
running as SYSTEM in Session 0 cannot use that desktop. If setup ran as SYSTEM,
repeat setup as the intended desktop user before changing the task.

For Android builds, install JDK 17 and the Android SDK, then run without
administrator rights:

```powershell
npm install --global stim@latest
stim service install --serve --path-prepend "C:\Program Files\nodejs" `
  --env JAVA_HOME="C:\Program Files\Eclipse Adoptium\jdk-17" `
  --env ANDROID_HOME="$env:LOCALAPPDATA\Android\Sdk"
```

Put the real Node first with `--path-prepend`: a version manager's `node.exe`
shim breaks Expo's config loader. A Windows task keeps the build it was
installed with, so install again after an update. Very deep native paths can
still refuse with `STIM_PATH_TOO_LONG`.

## Local network, without Tailscale

A worker on your local network can take builds without Tailscale.

<StimTabs code={`# on the worker: listen on one private address
stim settings set server.lanAddresses '["10.0.0.92"]'

# on this machine

stim remote add local:10.0.0.92`} />

Run the printed `stim setup` on the worker. It prints the worker's server key
fingerprint. Then run `stim remote list` here, in a terminal: it asks whether
the fingerprint matches. Answer `y` only when it does. Never let an agent answer
this question for you.

- On a local network nothing vouches for an address, and anyone with the ticket
  and a route to the worker can spend it.
- On a laptop, name an address, not an interface: an interface follows the
  laptop onto any network it joins.
- With the macOS firewall on, choose **Allow** when macOS asks about the
  server's `node`. On Linux, open TCP port 7787 to your local network.

## Pause incoming work

On the worker, pause new builds or devices; running ones finish:

<StimTabs code={`stim settings set server.buildsPaused true
stim settings set server.devicesPaused true`} />

## Keep the worker awake

<StimTabs code="stim settings set server.keepAwake true" />

## Keep a Mac ready for macOS apps

`stim macos --remote` needs a Mac with an unlocked screen and an active display.
Automatic placement skips a Mac that is locked or has no display, and naming one
refuses before the build. Simulators and emulators are not affected. A worker
whose stim-server predates this check is not skipped.

`stim doctor` on your machine reports what each approved Mac says about itself:
a screen that is locked now, settings that will lock it, a LaunchAgent that needs
`stim service install`, and an `agent-device` that is missing or too old while
`hosting.agentDriver` allows it. `stim service status` and `stim doctor` on the
Mac list the settings too.

Stim prints these commands and never runs them. Anyone who can reach an unlocked
Mac can use it, so run them only on a Mac where you accept that:

```bash
defaults write com.apple.loginwindow DisableScreenLock -bool true
defaults -currentHost write com.apple.screensaver idleTime -int 0
defaults write com.apple.screensaver askForPassword -int 0
sudo pmset -a displaysleep 0
```

## Undo

- Here: **Settings > Connections > This machine uses > Remove**, or
  `stim remote remove <machine>`. This forgets your credentials for it, and
  the apps it built stop being cache hits here.
- On the worker: the approval stays until a person runs the
  `stim pairings revoke <id>` command that removal prints.
- On the worker, `stim service uninstall` removes the service and the route its
  install created. macOS permissions stay; remove them in System Settings.

## Security model

- Connections run over private Tailscale Serve routes, never Funnel, or over the
  local network addresses you name. Every connection also runs Stim's own
  authenticated, encrypted handshake. The worker knows the client by its key, and
  the client pins the worker's key. A network address never decides who a
  machine is.
- **Build approval runs your project's code on the worker as its user:** config
  plugins, CocoaPods hooks, Xcode script phases, Gradle plugins. It is not a
  sandbox. Approve only machines you trust. Approved clients can also request
  managed server updates.
- An offloaded build sends your tracked and untracked files, the gitignored
  files the build reads (such as Expo `.env` files), and the environment
  variables the build reads from your shell, which is every variable in your
  shell when project code enumerates `process.env`. These can hold secrets: Stim
  assumes every paired machine belongs to you. It never sends `node_modules`,
  Stim's own secrets, or toolchain and home paths.
- For macOS Swift packages, Stim runs `swift package describe` on this Mac to
  identify ignored package manifests, target sources, headers, module maps,
  resources and local binaries such as `.xcframework` bundles. This includes
  local package dependencies inside the repository. Ignored `.build`,
  `DerivedData`, `node_modules`, `.env` and `.env.*` files stay here. The worker
  requests only file contents it does not already have. If this Mac cannot
  describe the package, Stim tells you why, sends only Git-visible files and
  skips the completed-app cache.
- Signing files in the checkout, such as keystores, `keystore.properties`,
  `*.p8`, `*.p12` and provisioning profiles, are sent like any other file.
  iOS device builds are signed here and never offload.
- **A worker you build on can run code on this Mac.** The iOS simulator app or
  macOS app it returns runs as your user when it runs on this Mac. An Android
  emulator app runs inside the emulator. Nothing here checks what the returned
  code does, and the sha256 this machine checks is the one the worker declares.
  Build only on workers you trust as much as this Mac.
- **An app a worker built stays a cache hit here only while that worker stays
  paired under the same key.** Stim records the worker's pinned key on each
  cache entry it stores from an offload. After `stim remote remove`, or when the
  worker's key changes, those entries are misses and the next build replaces
  them. Entries stored before Stim recorded this are kept as hits.
- **An iOS app built under the worker's own fingerprint stays with that project
  and worker.** When this machine has no CocoaPods, the worker runs
  `pod install` and can report a fingerprint this machine cannot recompute.
  Stim stores that app under a key that also names the worker and the project,
  so no other project and no local build installs it.
- **A release built on a worker is only as trustworthy as that worker.** An
  Android release offload signs the APK the worker built with your local
  release key.
- **Clients that share one build worker must trust each other.** The worker
  keeps each client's files in its own directory, and nothing else separates
  them. A build that runs as the worker's user can change another client's
  files there.
- **`device-host` runs a hosted macOS app as native code, as the host user.**
  There is no sandbox. Approve only clients you expect.
- **A paired viewer with `control` can read the device clipboard.** A simulator
  or emulator may share its clipboard with the host Mac, so that can include
  what you copied on the host. A share link with control can only write the
  device clipboard, never read it.
- Before a client authenticates, a worker answers only the handshake, its
  version, and setup progress named by a ticket. It rate-limits unauthenticated
  connections.

## Troubleshooting

- **`STIM_OFFLOAD_REFUSED`:** the named worker cannot take or finish the build.
  The reason names what differs. See [troubleshooting](./troubleshooting.md#STIM_OFFLOAD_REFUSED).
- **`STIM_HOSTING_REFUSED`:** the host is unreachable or cannot confirm the
  session. Retry the same host, or run `stim stop` once it answers.
- **Unreachable:** run `stim doctor`, or open the machine in Desktop, to see where
  the connection fails. If a worker refuses tailnet connections, run
  `stim serve --tailnet` on it once so it always listens on the tailnet.
- **`outdated`:** `stim doctor` reports a worker whose stim-server is older
  than this machine's peer version. A 2.x worker takes
  `stim remote update <machine> --to <version>` here, with the version this
  machine runs. A 1.x worker cannot: on the worker,
  install the Stim this machine runs and reinstall its service, as
  [Services and remote machines](./migrate-to-2.md#6-services-and-remote-machines)
  describes, then approve this machine as doctor shows, or run
  `stim remote add <machine>` here.
- **Slow or skipped:** `stim logs --source placement` shows why each machine was
  picked or skipped.
- **The worker itself:** run `stim doctor` and `stim service status` there.

Your agent finds the details in `stim guide lifecycle hosted-ios`,
`stim guide lifecycle hosted-android` and `stim guide settings`.
