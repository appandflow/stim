# LLP 0037: Linux desktop apps (`stim linux`)

**Type:** Decision
**Status:** Active
**Systems:** CLI, Core state, Claims, Server, Desktop, Mobile
**Author:** Janic Duplessis / Antigravity
**Date:** 2026-12-12
**Related:** LLP 0007, LLP 0009, LLP 0010, LLP 0017, LLP 0020, LLP 0036

## `stim linux` mirrors the owned desktop app supervisor model

`stim linux` builds, stages, and launches a native Linux desktop application
using either automatic project discovery (Cargo, Meson, or CMake, optionally
narrowed with `linux.product`) or an explicit `linux.buildCommand` +
`linux.executable` pair for custom layouts (`linux.executable` without
`linux.buildCommand` is refused). Inferred Cargo builds pass
`--message-format=json-render-diagnostics` and verify Cargo's emitted
`compiler-artifact` executable path against the planned binary before staging.
Inferred CMake and Meson builds refresh their build graph on every run
(`cmake -S/-B` and `meson setup` or `meson setup --reconfigure`) before
compiling. Staging copies the executable and sibling shared libraries or runtime
files (`.so`, `.so.*`, `.gresource`, `.pak`, `.dat`, `.json`, `assets/`,
`resources/`, `share/`, `locales/`) into the workspace's `$STIM_HOME` runtime
directory (`linux/app/`) while enforcing canonical containment inside the
configuration build directory for inferred builds and inside the project root
for custom builds.

Like `stim macos` (LLP 0017) and `stim windows` (LLP 0036), `stim linux`
launches the staged executable through a per-workspace supervisor (`linux-run`)
that:

- Spawns the app in its own POSIX process group (`detached: true`) so `stim stop`
  signals the full process group (`SIGTERM` then `SIGKILL`) and waits for
  process-group drain (`!processGroupAlive(pid)`).
- Keeps the workspace's exclusive Linux runtime claim (`linux/runtime.lock`)
  child pending (`{"record":null}` under LLP 0007) until process-group drain is
  confirmed, so a killed supervisor or unconfirmed drain cannot be auto-recovered
  as dead while descendants may still run.
- Pipes stdout and stderr line-by-line into `linux.ndjson` and records exit codes
  (marking unexpected non-zero exits with `linux_app_crash`).
- Supports `--configuration <Debug|Release>` (default `Debug`), `--plan --json`,
  and `linux.*` settings registered in `packages/core/state/settings-registry.ts`.

## Maintainer decision

Maintainer decision: "add linux to the list too, can make a little vm like we did on windwos and implement stim linux", 2026-12-12 ([#7313](https://github.com/appandflow/stim/issues/7313)).

## Remote builds and hosted apps

The Linux builder and host are independent. Only a worker with `build`
approval runs the synced checkout's build. It takes a build slot, resolves
the project in the worker checkout, runs the local build and staging checks,
and returns the staged directory. The client can run it locally on Linux or
deliver it to a Linux host. The manifest digest identifies the build. These
jobs do not reuse cached artifacts (LLP 0009).

Hosting requires `device-host` approval. The app runs as the worker user
without a sandbox. The client records the reserved session before upload.
The worker verifies the digest of the manifest and every regular file, rejects
links and requires the named executable. The session owns a private home and
uses the same POSIX supervisor as a local launch. Headless verification runs
in the app's own display, such as a private Xvfb display or Wayland compositor.
Hosting grants no access to the rest of the worker's desktop.

Automatic placement reuses the recorded host before probing capacity so a
single-slot worker can replace the app occupying its slot. Changing hosts
requires an explicit stop. Status probes the installed attempt. Log reads
copy new records by session cursor even when the build wrote no local logs.
Stop, revocation and idle reclamation use LLP 0010's session cleanup.

## Desktop and Mobile

Maintainer decision: "Yes!" ([#7324](https://github.com/appandflow/stim/issues/7324), Linux parity with [#7319](https://github.com/appandflow/stim/issues/7319)).

Desktop requests a Linux build preview and runs the app through the same-home
engine (LLP 0012). The preview reports the product, configuration and placement
without sending project commands or launch arguments. A Linux app has one
workspace runtime, so Desktop omits device slots and keeps the recorded host
when running again. Desktop and Mobile show status, build history and logs.

## Live Linux app windows

Maintainer decision: "Yes!" ([#7325](https://github.com/appandflow/stim/issues/7325), Linux parity with [#7320](https://github.com/appandflow/stim/issues/7320)).

The owning server advertises `linux-window` for local and relayed JPEG streams.
A read pairing can view live frames. Desktop needs control to pin an app window
or send mouse and keyboard events. Mobile stays read-only. The worker verifies
the session owner, claim, slot, installed attempt and staged executable before
opening the helper. Window inventory and selection reuse `macos-windows` and
`input.window`. Recording, replay and agent drivers remain unavailable.

The helper checks the staged executable and process start ticks in procfs.
X11 clients can set their own `_NET_WM_PID`, so XRes must independently match
the launched PID. Composite supplies the window pixmap even under overlapping
windows. The helper excludes windows with visible foreign children and directs
events to the selected client with XSendEvent. Global input could follow focus
to a different process. This limits support to X11 clients of the launched
process on a local display that accept synthetic events.
