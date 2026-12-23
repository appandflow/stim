---
title: 'Devices and cleanup'
sidebar_position: 3
description: 'Owned devices, phones, slots, and what Stim deletes'
---

import StimTabs from '@site/src/components/StimTabs';
import PromptBox from '@site/src/components/PromptBox';

:::note[Command examples]

Commands use `stim`. If it is not installed globally, replace `stim` with
`npx stim`.

:::

Each workspace gets its own simulator or emulator, which Stim creates, reuses
and cleans up. Stim boots and deletes only devices it can verify it created. A
device named `stim-...` that Stim did not record is not touched.

<StimTabs
code={`stim ios
stim android
stim status`}
/>

With Stim Desktop installed, devices open in its viewer. To use the platform's
own window instead, set `iosSimulatorApp` to `xcode` or `androidEmulatorApp` to
`emulator`.

## Experimental Android APKSim

On Apple Silicon macOS, put
Google's Android CLI 1.1.17205650 or later on PATH. Initialize the APKSim pack yourself
and review any terms before running Stim. Stim uses the regular local arm64
APK build and cache. Set the existing machine preference
`androidEmulatorApp` to `emulator` for a standalone window. With
`stim-desktop`, APKSim runs headless at 720 × 1600 and 280 dpi. This keeps
the same layout in density-independent pixels as the default window.
Watch the app in [Desktop](./desktop.md), on a [paired phone](./phone-app.md)
or with [a share link](./share.md). With control, you can tap, drag, type,
press Back and rotate the display. APKSim has no replay recording.

<StimTabs
code={`stim settings set android.runtime apksim --scope workspace
stim android
stim device screenshot screen.png --platform android
stim device location android --set 45.5,-73.6
stim reload android
stim logs --source device
stim stop
stim settings unset android.runtime --scope workspace`}
/>

Each workspace has one instance in the default slot. It counts against
`concurrency.maxDevices`. Stop keeps app data. Removing the workspace
reclaims the sandbox. Running `stim android` again replaces the app. Stim
captures stdout, stderr and the exit code. No released agent-device supports
attaching to an instance Stim launched. Use `stim logs` and `stim device`
or select a local build of [agent-device #5857](https://github.com/callstack/agent-device/pull/5857).

```sh
export STIM_AGENT_DEVICE_BIN=/path/to/agent-device/bin/agent-device.mjs
stim agent-device open com.example.app --platform android
stim agent-device snapshot --platform android
stim agent-device close --platform android
```

Replace `com.example.app` with the Android application ID. Set the variable
in the shell driving APKSim. Keep the shared agent-device installation
available for cleanup by Desktop and idle shutdown. Close leaves the app
running. Use `stim android` for installation and development links,
`stim reload android` for updates and `stim revive` after a stop. Repeat
the open command if the session needs to attach again.

The preview engine crashes more often on startup with a window than
headless. Use `stim settings set androidEmulatorApp stim-desktop` for
headless launches. Until launch verification finishes, Stim retries SIGSEGV
before an activity resumes, including a second launch by the development
client. The total limit is four retries headless or two with a window. Each retry
preserves app data and starts 500 ms after the engine exits. Stim logs each
retry. If every retry crashes, run the same command again before
switching to the emulator.

Idle cleanup stops the instance and keeps its app data. Run `stim revive`
to resume the installed app. Changing the package ID clears the previous
app data. `stim reload android` asks Metro to reload JavaScript. Verify the
result with a screenshot.

Recent input in the focused APKSim window counts as activity. A live APKSim
viewer or controller also keeps the workspace awake.
The preview engine crashed on 4 of about 95 reloads, all more than about
40 seconds after launch or the previous reload. At 75 seconds, 2 of 9
reloads crashed. The logs showed SIGPIPE, then a JNI environment error
and SIGABRT. Stim checks the engine for one second after the request.
If it exits, run `stim revive` to restart the app.

Use `stim device screenshot` for a PNG, then `click` and `scroll` at its
pixel coordinates. Focus an editor before `type`. Use `key` for keys such as
`backspace`. APKSim accepts location updates and grants every permission.
It has no permission changes, push, network toggle, clipboard, second app,
Home, Recents, Power or free multitouch. With no home screen to return to,
Back at the root screen closes the app. Run `stim revive` to open it again.

This preview supports API 37 and one process per app. It lacks Google Play
Services and physical device support. Apps that use JNA, including those with
UniFFI Kotlin bindings, cannot run on APKSim. Switch this workspace to the
emulator with `stim settings set android.runtime emulator --scope workspace`.

APKSim builds and runs locally.
With `android.remote` or `remote.build` set to `auto`, Stim uses this Mac.
Stim refuses explicit remote targets, including named machines.
The undocumented control protocol can change with
Android CLI updates. Choose `emulator` (the default) for ordinary AVD support.

## Several devices in one workspace

A slot is a named device in the same workspace. Slots share one Metro server
and the build cache.

<PromptBox title="Test a change on multiple devices">
{`Use Stim to test this change on an iPhone simulator, an iPad simulator, and my connected iPhone in this workspace. Use slots named phone, tablet, and hardware. Reuse those slots on later runs. Check the UI and errors on each target, report what you verified, and leave the devices running for me.`}
</PromptBox>

The agent runs something like:

<StimTabs
code={`stim ios --slot phone
stim ios --slot tablet --device-type "iPad Pro 13-inch (M5)"
stim ios --slot hardware --device
stim logs --slot tablet --errors
stim stop --slot tablet`}
/>

`stop --slot <name>` stops one device and keeps Metro and the other slots.
Plain `stim stop` stops all of them. With more than one device of a platform
running, Stim cannot always prove which device loaded the bundle, so the launch
can report `unverified`.

## Choose the device

By default `stim ios` creates the newest numbered iPhone on the newest
installed runtime, and `stim android` the newest installed system image for
your CPU, with the `pixel_6` profile. When no system image is installed, Stim
installs one with `sdkmanager`. Pick a model with `--device-type` and
`--runtime` (iOS) or `--system-image` and `--device-profile` (Android), or set
them in `.stim.json`. A workspace that already owns a different model refuses
instead of replacing it; use a new `--slot` for the second model.

## Physical phones

Run on a connected phone with `stim ios --device [udid]` or
`stim android --device [serial]`. Stim leases the phone for the run so two
workspaces never install on it at once. `stim device lock ios|android` holds
the lease for a set time, 5 minutes by default and 30 at most.

A physical iPhone needs a development signing profile that lists it. The first
time, `stim device provision ios` registers the phone with your Apple team; it
is the only command that changes your developer account, and it asks first:

<PromptBox title="Set up my iPhone for signing" response={`Provisioning would register this iPhone with team ABCDE12345 and refresh the development profile. Confirm?`}>
{`My iPhone is connected but stim ios --device fails on signing. Run stim device provision ios without --yes, show me what it would change, and wait for me to confirm.`}
</PromptBox>

Stim Desktop and the phone app can watch a leased
Android phone and control it with permission. A physical iPhone is view only,
and must be unlocked, trusted and connected by USB.

Stim never deletes or erases a physical device.

## Stop and idle shutdown

`stim stop` shuts down the workspace's devices and never deletes them. The
device stays assigned, so the next run only pays a boot. An owned iOS simulator
stays booted for `pool.bootedGraceMinutes` (15 by default) while memory allows,
so a quick restart skips the boot. Set it to `0` to shut down at once.

After `idle.minutes` (60 by default) with no activity, Stim stops Metro and
shuts down the workspace's devices. App logs alone do not count as activity.
Its build outputs stay unless disk runs short on their volume. After
`idle.dormantDays` (1 day) its build outputs and owned devices are deleted; [How cleanup works](./maintenance.md) has every
phase. Set it to `0` to turn idle stop off:

<StimTabs code="stim settings set idle.minutes 60 --scope machine" />

Run `stim revive`, `stim ios` or `stim android` to use the workspace again.

A device that [Argent](https://github.com/software-mansion/argent) drives
does not count as idle while Argent's helper processes for it run. They end
with Argent's tool-server, which stays up while an editor keeps Argent's MCP
server connected, since its health check counts as use. Once nothing calls it,
a tool-server Argent started itself exits after 30 minutes; one started with
`argent server start` and no `--idle-timeout` runs until it stops.

Set `agentDriver` (`auto`, `agent-device`, or `argent`; default `auto`,
overridden by `STIM_AGENT_DRIVER`) to choose which local automation tool Stim's
launch output points a coding agent to. With `auto`, Stim selects `argent` when
Argent is on `PATH` or installed in the project and `agent-device` is not
installed, and `agent-device` otherwise. When `argent` is resolved, local owned
iOS simulators and Android emulators print `stim argent describe` (a scoped
wrapper around `argent run` that binds this workspace's device, blocks foreign
devices and lifecycle tools, revives idle workspaces, publishes live presence,
and logs actions to `stim logs --source agent`). macOS apps, web pages, and EAS
simulators keep `agent-device`, and hosted devices keep the host's advertised
driver.

<StimTabs code="stim settings set agentDriver argent --scope machine" />

## Memory

A booted iOS simulator uses roughly 1 to 2 GB of RAM and an Android emulator 2
to 3 GB. Stim slims every iOS simulator it owns: it turns off background system
services such as push, StoreKit, Spotlight, Siri and iCloud, which cuts each
simulator's memory several times over. Slimming needs iOS 18.5 or newer.

If your app needs one of those features, keep it with an `ios.simslimProfile`,
or set `ios.simslim` to `off` for the project. When the app asks for a service
slimming turned off, Stim logs a warning that names the category to keep.

<PromptBox title="Fix a feature slimming turned off">
{`A system feature such as push, StoreKit or Contacts does not work in my app on the Stim simulator. Check stim logs for a warning that slimming turned it off, and if one names the feature, add its category to the except list of an ios.simslimProfile.`}
</PromptBox>

Under memory pressure, `stim doctor` and slow boots name any process with an
abnormal footprint, such as a leaked `fseventsd`, Watchman or Gradle daemon,
and print the command to restart it. Stim never runs that command itself. Stim
Desktop lists them under **Machines > This Mac > Resource Usage**.

## Replay

`stim-server` records owned devices and the owned Chrome page while an agent
drives them or the phone app watches them. It keeps the last 15 minutes per
device. Scrub back in Stim Desktop or the phone app to see what an agent did.
Recordings stay on your machine and go only to Stim Desktop and paired phones.
Turn them off with:

<StimTabs code="stim settings set recording.enabled false --scope machine" />

When Stim Desktop or a viewer types into an owned iOS simulator, Stim turns on
its hardware keyboard, so the on-screen keyboard stays hidden until an XCTest
run, such as agent-device, brings it back.

## What Stim deletes

| Action                        | What happens                                                                                                                                         |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `stim stop`                   | Shuts down the workspace's devices and releases its leases. Deletes no local device.                                                                 |
| `stim worktree remove`        | Reclaims the workspace and parks its owned devices for reuse, or deletes them at critical disk pressure, with parking at `0`, or when parking fails. |
| `stim gc --dry-run`           | Shows what `stim gc` would delete. Deletes nothing.                                                                                                  |
| `stim gc`                     | Deletes stale owned devices, devices of workspaces idle for `idle.dormantDays` (1 day), unused simulator runtimes, and more.                         |
| `stim gc --pressure critical` | Also makes every idle workspace dormant, which deletes its owned devices.                                                                            |

Each platform parks up to three devices by default (`pool.iosParkedMax`,
`pool.androidParkedMax`). Before reusing one, Stim uninstalls every other user
app and clears the kept app's data; an iOS simulator also has its privacy
grants and keychain reset, and an Android emulator still short on `/data` has
its user data wiped. Stim also deletes iOS simulator runtimes no simulator uses; [How
cleanup works](./maintenance.md#deletion-rules) has that rule and the rest.
Stim never touches simulators you created or physical devices.

## Devices on other machines

- **Another Mac.** `stim ios --remote <mac>` runs on an approved Mac with Metro
  kept here. A person at that Mac approves the `device-host` grant, which lets
  your machine run native code there as that Mac's user, without a sandbox, so
  approve only clients you expect. See
  [Remote machines](./remote-machines.md).
- **EAS Simulator.** `stim ios --remote eas --eas-profile <profile>` runs a
  downloaded EAS build on an EAS cloud simulator. Sessions are billed by EAS.
  Stim ends each session it creates after `remote.easMaxDurationMinutes` (30 by
  default), and `stim stop` ends it sooner. A failed install leaves the session
  running and billed until you rerun or stop. It needs `eas-cli` 21.6.0 or
  later, logged in with `eas login` or `EXPO_TOKEN`. This also works from
  Windows or Linux with `agent-device` and `ngrok` or `cloudflared` for the
  Metro tunnel. See [EAS development builds](./eas-builds.md).
- **DeviceRouter.** `stim ios --remote devicerouter` (or `android`) books a
  cloud device through `agent-device connect cloud`, capped by
  `remote.deviceRouterMaxMinutes` (15 by default) and
  `remote.deviceRouterMaxUsd` (1.00 by default). It is explicit-only (never an
  automatic fallback), needs `agent-device` 0.22.4 or later signed in with
  `agent-device auth login` or `AGENT_DEVICE_CLOUD_API_KEY`, and disconnects on
  `stim stop` and `stim worktree remove`.
- **An Agent Device daemon.** `stim ios --remote proxy` (or `android`) runs on
  a device an existing Agent Device daemon serves, with its URL and token.
- EAS, DeviceRouter, and proxy devices cannot prove a Release or native launch,
  so it stays unverified, and they collect no device logs or crash reports.
- **Your tailnet.** Set `metro.tunnel` to `tailscale` and run
  `stim start --remote` to serve Metro to a device on the same tailnet. Stim
  never enables Funnel.

## Agent detail

The agent reads the version-matched rules with `stim guide lifecycle pool`,
`stim guide lifecycle lease`, `stim guide lifecycle simslim` and
`stim guide cleanup gc`.
