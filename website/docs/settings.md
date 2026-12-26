---
title: 'Settings reference'
sidebar_position: 2
description: 'The settings worth knowing, how layers work, and every setting'
---

import StimTabs from '@site/src/components/StimTabs';
import PromptBox from '@site/src/components/PromptBox';
import ArchiveSettings from './_generated/settings-archive.md';
import BudgetSettings from './_generated/settings-budget.md';
import EnvSettings from './_generated/settings-env.md';
import MachineSettings from './_generated/settings-machine.md';
import MaintenanceSettings from './_generated/settings-maintenance.md';
import ProjectSettings from './_generated/settings-project.md';

:::note[Command examples]

Commands use `stim`. If it is not installed globally, replace `stim` with
`npx stim`.

:::

Most projects need no settings. This page lists the ones a person decides:
cost, disk, memory, cleanup, where work runs, and what is exposed. Your agent
reads the full rules from `stim guide settings`.

<PromptBox
title="Review my settings"
response={`3 settings differ from their defaults:
ios.deviceType "iPhone 17 Pro" (workspace), concurrency.maxDevices 4 (machine), recording.enabled false (machine).`}

>

{`Run stim settings --json and tell me which settings are not at their defaults and which layer sets each one.`}
</PromptBox>

## Read and change settings

```bash
stim settings                                   # every setting, its value and its layer
stim settings get ios.deviceType
stim settings set ios.deviceType "iPhone 17 Pro" --scope workspace
stim settings unset ios.deviceType --scope workspace
```

## Settings layers

Stim uses the first value it finds, in this order:

1. An environment variable that overrides the setting.
2. `--scope workspace`: this app in this checkout, stored in `~/.stim/config.json`.
3. `--scope repo`: every checkout of the repository, in the same file.
4. `--scope committed`: `.stim.json` beside the app's `package.json`, committed with the project.
5. `--scope machine`: a default for every project on this machine, in `~/.stim/config.json`.
6. The Stim default.

Each setting lists the layers it accepts in the tables below. A value of the
wrong type is refused by name, never silently replaced by a default.

For editor completion, point `.stim.json` at the shipped schema:

```json
{
  "$schema": "https://unpkg.com/stim@2/dist/settings.schema.json",
  "ios": { "deviceType": "iPhone 17 Pro" }
}
```

## Committed settings

Each app in a monorepo reads its own `.stim.json`. Do not put secrets in it:
keep them in ignored files, which `worktree warm` carries into a worktree.
`android.keystorePassword` is stored there only as an `env:` or `file:`
reference, and `stim settings` never prints it.
`cache.provider` names a module Stim runs in every worktree of the app, so
review a committed value the way you review a build script.

## Settings worth knowing

`android.runtime` defaults to `emulator`. The [experimental APKSim
runtime](./owned-devices.md#experimental-android-apksim) requires Apple
Silicon macOS and Android CLI 1.1.17205650+. Attaching agent-device to APKSim requires agent-device 0.22.11 or later.

### Cost

- `remote.easMaxDurationMinutes` (default `30`): EAS stops each EAS Simulator
  session Stim creates after this many minutes, which bounds the bill for a
  session nobody ended. `stim stop` and `stim gc` end it sooner.
- `remote.deviceRouterMaxMinutes` (default `15`, machine only) and
  `remote.deviceRouterMaxUsd` (default `1`, machine only): duration and USD
  spend caps passed to `agent-device connect cloud` for `--remote devicerouter`.
  DeviceRouter is explicit-only and never used as an automatic fallback.
- `remote.easBuildFallback` (unset by default): an `eas.json` development
  profile. When no build slot is free here and no remote machine takes a
  cache-missed Expo debug build, Stim builds it on billed EAS Build with that
  profile instead of waiting. See [EAS development builds](./eas-builds.md).
- `remote.easFallback` (default `false`): when this machine is at its device
  cap and no remote machine takes the run, run on a billed EAS Simulator
  instead of waiting. See [EAS development builds](./eas-builds.md).

### Disk

- `disk.minFreeGb` (default `10%` of volume, clamped to `40`–`100` GB),
  `disk.criticalFreeGb` (default `3%` of volume, clamped to `15`–`30` GB),
  `disk.hardFloorGb` (`5`): below the first two, the Stim daemon starts
  reclaiming caches, devices, build outputs, stale runtimes/system images and
  dormant workspaces, with tighter staleness ages at critical. Below the hard
  floor, `start`, `ios` and `android` refuse with `STIM_LOW_DISK`. `0` turns a
  threshold off. Disk pressure still becomes critical below the hard floor,
  even when `disk.criticalFreeGb` is `0`.
- `disk.criticalDependencyMinGb` (`1`, or
  `STIM_DISK_CRITICAL_DEPENDENCY_MIN_GB`): an idle `node_modules` or Pods
  tree, in a linked worktree or a main checkout, must exceed this private
  size in GiB for the disk-pressure ladder to delete it.
  `stim gc --dry-run --pressure critical` can use a different minimum from the
  daemon, whose value governs acting runs it executes.
- `storage.dir` (machine only): an existing absolute directory, usually on
  another disk, for the build cache, Metro cache, compilation caches and each
  workspace's build output. The command also sets `server.workerRoot`, where this machine builds for others, to
  a folder in it, unless you chose another. The rest of the Stim home stays
  where it is, and nothing is moved. When the directory
  does not answer, builds and new dev servers refuse with
  `STIM_STORAGE_UNAVAILABLE` and work again once it does.
  `stim guide settings storage-dir` has the details and the steps to move a
  Stim home off an external disk.
- `caches.buildCache`, `caches.metroCache` and `tempDir` move one cache or the
  temporary copies to another volume (absolute paths, machine only).
- `ios.autoInstallRuntime` (default `false`): allow Stim to install an iOS
  runtime you asked for. A runtime download is typically 8 to 10 GB and needs
  20 GB free. Maintenance deletes an older runtime only when no
  simulator uses it and no project pins it with `ios.runtime`; remove others
  in Xcode Settings > Components.

#### Installing a missing Android system image

`android.installImages` (default `auto`) lets `stim android` install a missing
system image (about 2 GB) with the SDK's `sdkmanager`. It never accepts an SDK
license for you. Set it to `never` on a metered connection or a full disk:

```bash
stim settings set android.installImages never --scope machine
```

### Memory and parallel work

- `concurrency.maxBuilds` and `concurrency.maxDevices`: how many native builds
  and booted owned devices run at once. `0` derives them from the machine:
  `max(1, floor(CPU cores / 6))` builds and
  `max(2, floor((RAM - 4 GB) / 1.5 GB))` devices. Extra runs wait in line.
- `concurrency.maxIosDevices`, `concurrency.maxAndroidDevices`,
  `concurrency.maxMacosApps`: tighter caps per platform.
- `idle.minutes` (default `60`): after this long without activity a workspace
  goes idle. Its dev server stops and its devices shut down; its build outputs
  stay unless disk runs short on their volume. While disk is critical the wait is at most 15 minutes. `stim revive` resumes it. `0` keeps everything running.
- A booted iOS simulator takes roughly 1 to 2 GB of RAM, an Android emulator
  2 to 3 GB.

```bash
stim settings set concurrency.maxDevices 4 --scope machine
```

### Cleanup and retention

- `daemon.mode` (default `on`, `off` in CI): `report` logs what automatic
  cleanup would do and deletes nothing; `off` runs no pass, but `stimd` still
  stops a dev server it runs and the workspace's devices after `idle.minutes`.
- `maintenance.keep` (project): pin a workspace so nothing automatic touches
  it.
- `maintenance.removeFinishedWorktrees` (default `true`): remove linked
  worktrees whose branch or pull request finished.

[How cleanup works](./maintenance.md) lists the phases, the idle and dormant
days, the disk thresholds, the caps and the other settings that change what
Stim deletes by itself.

```bash
stim settings set daemon.mode report --scope machine   # see what it would delete first
```

### Where work runs

- `remote.machines`: the other machines this one may build on and run devices
  on, in priority order. Add one with `stim remote add <machine>`; a person on
  that machine approves it.
- `remote.build` (default `auto`): `local`, `auto` (here while this machine has
  room), `remote`, `remote-only`, or a machine name.
- `linux.remoteBuild` selects a Linux builder using the same choices as
  `remote.build`. It overrides `remote.build` for Linux apps. The environment
  variable `STIM_REMOTE_BUILD` and the flag `--remote-build` take precedence.
- `ios.remote`, `android.remote`, `macos.remote`, `windows.remote`, `linux.remote`: where the simulator,
  emulator, or desktop app runs (`ios.remote` and `android.remote` also accept `eas` (billed) and `proxy`).
- `server.acceptClientBuilds` (default `false`, on the worker): lets an
  approved client push its own Stim build to this machine's server.
- `hosting.agentDriver` (default `none`, on a hosting Mac): `auto`,
  `agent-device`, or `argent` lets a client's coding agent drive the devices
  this Mac hosts for it.

See [Remote machines](./remote-machines.md) for setup, approvals and the
security model.

### Network exposure

`stim share` publishes a public link. Choose how it is reached:

```bash
stim settings set share.exposure proxy                      # auto (default), tailscale or proxy
stim settings set share.publicUrl https://demo.example.com  # links print under this address
stim settings set share.port 7790                           # loopback port the proxy forwards to
```

`auto` uses Tailscale Funnel when Tailscale is installed and logged in.
`proxy` never runs `tailscale serve` or `tailscale funnel`.
`share.trustForwardedFor` defaults to `false`. Enable it for per-client
login limits in proxy mode only if your reverse proxy overwrites or appends
`X-Forwarded-For` itself. See [Share a running app](./share.md).

Two other settings open this machine to others:

- `server.lanAddresses` (default empty): stim-server also accepts machines and
  phones on these local network addresses, authenticated and encrypted but
  without TLS. See [remote machines](./remote-machines.md).
- `metro.tunnel`: `auto` gives Metro a public ngrok or cloudflared URL for a
  remote device; `tailscale` keeps it on your tailnet. See
  [dev server and logs](./dev-server-and-logs.md).

### Privacy

- `recording.enabled` (default `true`): `stim-server` records owned device
  screens while an agent drives them or the phone app watches, and keeps the
  last 15 minutes per device. Recordings stay on this machine and are served
  only to paired devices. `false` stops recording and deletes the recordings.
- `debug.logs` (default `false`): extra local debug logs under
  `~/.stim/logs/debug/`. Nothing is sent anywhere.
- `STIM_TRACE=<path>` writes one command's timeline as a Chrome trace. It holds
  full paths and arguments, so treat it like a log.

```bash
stim settings set recording.enabled false --scope machine
```

### Device windows

- `iosSimulatorApp`: `stim-desktop` (the default with Stim Desktop installed),
  `xcode`, `siniulator` or `none`. On Xcode 27, quitting Device Hub shuts
  down every booted simulator on the machine, including other agents' ones.
  Do not quit it to free memory.
- `androidEmulatorApp`: `stim-desktop` (the default with Stim Desktop
  installed) or `emulator`.
- `agentDeviceBin` selects the local agent-device executable. Set
  `"agentDeviceBin": "node_modules/.bin/agent-device"` in the app's `.stim.json`
  to use each worktree's own install. Absolute paths work too. A workspace
  override wins over the committed value, and `STIM_AGENT_DEVICE_BIN` wins
  over both. A broken setting stops the lookup. A remote host always uses
  its own install. See [agent-device](./commands.md#agent-device).
- `agentDriver` (default `auto`, overridden by `STIM_AGENT_DRIVER`): selects
  which local UI automation tool Stim's launch output points a coding agent to
  (`auto`, `agent-device`, or `argent`). `auto` resolves to `argent` when
  Argent is installed on `PATH` or in the project and `agent-device` is not,
  and to `agent-device` otherwise. Project and machine scopes; `stim status --json`
  reports `{ setting, resolved }` on each environment. Hosted devices keep the
  host's advertised driver, and EAS sessions keep their own agent command.

### Engine updates

`engine.autoUpdate` (default `off`): Stim does not update the engine or Stim
Host by itself. For a managed engine, `stim guide` checks public npm and
combines those results with stimd's observations. Release notices are
informational. Manual updates follow the engine's configured channel.
`stim engine status` reads the cached observations and also names an older
Stim Host. `on` lets `stimd` move the engine to the newest
release in its major on its channel and update an installed Stim Host to the
version that release pins. `auto` does the same for an engine Stim Desktop
installed or a service runs, and only Stim Host for any other. A new major is
never automatic: run `stim engine update` to move to it.

```bash
stim settings set engine.autoUpdate on --scope machine
```

A project that pins its `stim` version, for example as a dev dependency behind
a minimum-age rule, can turn off that check and the update line for everyone
who checks it out with `updateCheck.disabled` in the repository-root
`.stim.json`. Any nonempty `STIM_NO_UPDATE_CHECK` also turns it off:

```bash
stim settings set updateCheck.disabled true --scope committed
```

While `engine.autoUpdate` is `on` or `auto`, stimd checks for a newer engine
once a day. `updateCheck.disabled` does not change that check.
`engine.updateCheckMinutes` (default `1440`, at least `15`) sets how often, for
example to pick up `next` builds soon after they publish. stimd reads it at
each tick, so a change needs no restart:

```bash
stim settings set engine.updateCheckMinutes 30 --scope machine
```

### Runaway Apple background services

On macOS, `stim service install --helper` registers an optional root helper in
Stim Host. It restarts only PerfPowerServices, mds_stores, mdworker_shared,
photoanalysisd, mediaanalysisd and fseventsd when one uses more than 150% CPU or
2 GiB of memory for 10 minutes, at most once per hour. It needs administrator approval
in **System Settings > General > Login Items & Extensions**.
`stim service uninstall --helper` removes it. After Stim updates Stim Host, a
helper newer than 0.2.0 restarts on the new version by itself.

## Old setting names

Stim 2.0 removed some settings. `stim doctor` reports the ones a config file or
the environment still sets and prints the commands that fix them; the few that
could lead to deletion before you migrate also refuse `start` and the other
commands that act. See [Upgrade to Stim 2.0](./migrate-to-2.md).

## All settings

Generated from the settings registry, so it matches this release.

## Project settings

<ProjectSettings />

## Machine settings

These live only in `~/.stim/config.json`.

<MachineSettings />

### Disk thresholds

<BudgetSettings />

## Automatic maintenance

<MaintenanceSettings />

## Archive retention

<ArchiveSettings />

## Device recordings

`recording.enabled` takes the machine, repo and workspace layers; the workspace layer wins.
`STIM_RECORDING=0` overrides every layer.

## Stim daemon

`daemon.mode` and the idle settings above control it. `stim status` shows the
daemon's mode, its last action and each workspace's stage. Its log is
`~/.stim/daemon/daemon.ndjson`, which keeps weeks of what it did and why;
`daemon-recent.ndjson` beside it keeps a few days of per-tick debugging.

stimd keeps the starting command's `STIM_AGENT_DEVICE_BIN` for its lifetime.
Changes reach stimd at its next start, but `stim status --json` reads status
itself whenever its value is relative or differs from stimd's. The kept value
also applies to stimd's own agent-device lookups for every workspace, such as
device cleanup. Without the variable, stimd reads each workspace’s
`agentDeviceBin`. If the environment path does not exist, lookups fall back to the
fixed folders (`~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin`) and then
`PATH`.

## Environment variables

These override a setting and win over every layer:

<EnvSettings />

Stim also reads these, which have no setting:

| Variable                | Purpose                                                     |
| ----------------------- | ----------------------------------------------------------- |
| `STIM_HOME`             | Runtime state root, an absolute path. Default: `~/.stim`    |
| `STIM_METRO_PUBLIC_URL` | Public Metro URL for remote use                             |
| `STIM_RUN_ID`           | Id stamped on every log record of one `stim` invocation     |
| `STIM_TRACE`            | Write the command's timeline to this path as a Chrome trace |

For every rule, layer and interaction, run `stim guide settings`.
