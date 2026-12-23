# LLP 0040: Experimental Android APKSim runtime

**Type:** Decision
**Status:** Active
**Systems:** CLI, Core state, Cleanup, Server, Desktop, Mobile, Web shares
**Author:** Codex
**Date:** 2026-12-22
**Related:** LLP 0007, LLP 0013, LLP 0014, LLP 0017, LLP 0028, LLP 0037

## Maintainer decision

Maintainer decision: "Build a prototyupe with opt in option", 2026-12-22,
[issue 7524](https://github.com/appandflow/stim/issues/7524).

Maintainer decision: "I would prefer if stim launches the app like we have with reg emu workflow", 2026-12-22,
[issue comment](https://github.com/appandflow/stim/issues/7524#issuecomment-7962961943).

## Direct launch and ownership

The project setting `android.runtime` defaults to `emulator`. Selecting
`apksim` opts into Google's preview host runtime on Apple Silicon macOS.
It runs one process per app on API 37 without Google Play Services.
Apps using JNA, including UniFFI Kotlin bindings, cannot run on APKSim.
The engine reports Darwin to JNA and cannot run its generated callbacks.
Changing `os.name` only hides the library lookup failure. Stim reports
the missing `libjnidispatch.so` and directs the workspace to the emulator
([issue 7564](https://github.com/appandflow/stim/issues/7564)).

With `androidEmulatorApp` set to `emulator` it opens a window. The
`stim-desktop` preference runs headless with the phone profile at 720x1600
and 280 dpi. It keeps the default 411x914 dp layout and reduces the time
input waits for a PNG. Windowed launches keep their original profile.
Remote builds, hosting, physical devices and pooling remain unavailable.
For APKSim, `auto` selects the local machine for both build and device
placement. An explicit remote request fails and names its source.

Stim supervises `android apksim run` in its own process group. It captures
both output streams and records the exit code or signal on close. A clean
exit differs from a crash and from a Stim stop. No released agent-device supports
attachment. A local build of [agent-device #5857](https://github.com/callstack/agent-device/pull/5857)
selected with `STIM_AGENT_DEVICE_BIN` can attach. Stim checks the plain
open attachment promise in `open --help` because the build has no separate
capability flag and a development version alone proves nothing.

Stim verifies the resumed app, engine and socket before routing Android
commands to `apksim:<instance>`. Only Stim installs and launches the app.
Closing the workspace session releases the claim and leaves the engine
running. The daemon lives in the owned instance's `agent-device` directory.
The short path fits the macOS Unix socket limit and keeps different builds
from replacing the workspace daemon. Stop, idle shutdown and removal use
`daemon stop --clean` there before teardown, which also works with stock
0.22.5 when the cleanup process has no binary override.

Each workspace gets one short random name, a directory in the creation
ledger, and process identities for the supervisor and engine. The control
socket path must fit 103 bytes plus a terminator on macOS. A live instance
consumes one device slot. Stim checks the directory identity before reuse
or removal and the socket owner before asking the engine to quit. Stop
retains app data. Reclaim removes the directory only after verified exit.

## Preview workaround

The preview engine crashes more often on startup with a window than
headless. Set `androidEmulatorApp` to `stim-desktop` for headless use.
Until launch verification finishes, Stim retries a SIGSEGV before the
first resume or between a later activity launch and its resume. Expo's
development client can launch the activity again when opening a project
([issue 7580](https://github.com/appandflow/stim/issues/7580)). All attempts
share a limit of four retries headless or two with a window.
On 2026-12-23, 8 of 80 first headless starts of the Stim phone app crashed
this way, and 3 of 11 starts after a crash crashed again. One of the 80
requests needed a third relaunch and none needed a fourth
([issue 7570](https://github.com/appandflow/stim/issues/7570)). When retries run out,
the remedy suggests repeating the command first. After a failed launch it waits up to
5 seconds for the supervisor to exit, then reads the exit record. It waits
500 ms before relaunching, after confirming exit
of the process group. Each attempt keeps app data, obtains boot admission
and releases the boot marker before Metro verification. App exceptions,
cancellation, stop and crashes while resumed do not trigger a retry.

The user must initialize the pack before launch. Changing the package ID
replaces the sandbox and clears the old app data.

## Device control and idle shutdown

Maintainer decision: "Can u keep going trying to get parity with reg emulator and open agent device prs if needed", 2026-12-22,
[issue 7526](https://github.com/appandflow/stim/issues/7526).

Idle shutdown stops the instance and retains the installed app for revive.
Reload goes through Metro without adb reverse. Each device request checks
the recorded engine and socket owner. APKSim serves one connection at a
time. A double tap sends both taps on one verified connection. The engine
returns PNG screenshots and supports taps, scrolling, text, keys and location.
It grants all permissions and has no push, clipboard or network toggle.

Recent input in the workspace's focused APKSim window counts as activity.
The preview engine crashed on 4 of about 95 reloads, all more than about
40 seconds after launch or the previous reload. At 75 seconds, 2 of 9
reloads crashed. The logs showed SIGPIPE, then a JNI environment error
and SIGABRT. Stim checks the engine for one second after the request.
If it exits, run `stim revive` to restart the app.

APKSim has no launcher, so Back at the root activity ends the app. An
ordinary emulator shows its launcher and keeps the process. The engine prints
`back component=... root=true` and exits with code 0. Stim records both as
one reason, because a clean exit alone does not say why the app stopped. After
a Back, `stim agent-device` waits up to 300 ms for that record and names
`stim revive`. The Back command keeps its own exit code
([issue 7571](https://github.com/appandflow/stim/issues/7571)).

## Live view and input

Maintainer decision: "Can u keep going trying to get parity with reg emulator and open agent device prs if needed", 2026-12-22,
[issue 7527](https://github.com/appandflow/stim/issues/7527).

The recorded default Android launch selects the runtime. Desktop, phones
and signed-in share viewers subscribe through the owning server. One
frame source verifies the sandbox, ledger, processes and socket owner.
It keeps the socket identity only for that engine and stops on replacement.
The helper encodes PNGs as JPEG or video. Capture stops with the last
viewer. APKSim has no replay recording. An active viewer or controller keeps APKSim awake.
After input, a due capture goes next. Only consecutive moves
can replace one another. ControlHub keeps the pointer grab and the access
rules in LLP 0011 and 0012. APKSim takes one pointer, Back, keys, text
and rotation. There is no adb fallback.

## Readiness

The ordinary Android build and cache supply the arm64 APK. Stim extracts
unpacked native libraries when the installer omitted them, writes the Metro
host in app preferences before launch and sends the Expo development client
URL through APKSim's activity manager. Accepting a launch request proves
neither bundle delivery nor app readiness. The normal Metro verification
still determines the launch result.
