# LLP 0040: Experimental Android APKSim runtime

**Type:** Decision
**Status:** Active
**Systems:** CLI, Core state, Cleanup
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
With `androidEmulatorApp` set to `emulator` it opens a window. The
`stim-desktop` preference runs headless. There are no Desktop or phone
frames, remote builds, hosting, sharing, physical devices or pooling.

Stim supervises `android apksim run` in its own process group. It captures
both output streams and records the exit code or signal on close. A clean
exit differs from a crash and from a Stim stop. agent-device 0.22.5 refuses
to attach to a running instance with DEVICE_IN_USE. Stim refuses agent
commands without restarting the app or transferring ownership.

Each workspace gets one short random name, a directory in the creation
ledger, and process identities for the supervisor and engine. The control
socket path must fit 103 bytes plus a terminator on macOS. A live instance
consumes one device slot. Stim checks the directory identity before reuse
or removal and the socket owner before asking the engine to quit. Stop
retains app data. Reclaim removes the directory only after verified exit.

## Preview workaround

Retrying once is an implementation choice for this prototype. The preview
engine can exit on a native signal during startup. Stim waits for the
first process group to exit and retries in the same slot only when the
engine reports a native crash before verification. App exceptions,
cancellation, stop and later crashes do not trigger a retry.

The user must initialize the pack before launch. Idle cleanup leaves a
running instance alone. Reload, revive and stim device are unsupported.
Changing the package ID replaces the sandbox and clears the old app data.

## Readiness

The ordinary Android build and cache supply the arm64 APK. Stim extracts
unpacked native libraries when the installer omitted them, writes the Metro
host in app preferences before launch and sends the Expo development client
URL through APKSim's activity manager. Accepting a launch request proves
neither bundle delivery nor app readiness. The normal Metro verification
still determines the launch result.
