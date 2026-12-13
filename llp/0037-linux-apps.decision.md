# LLP 0037: Linux desktop apps (`stim linux`)

**Type:** Decision
**Status:** Active
**Systems:** CLI, Core state, Claims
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

## Phasing

1. **Phase 1 (this change):** Core `linux.*` settings & state, `stim linux` local
   build/stage/supervise/stop/status/plan/guide support with POSIX process-group
   containment.
2. **Phase 2 (stacked follow-up):** Remote Linux build offload (`--remote-build`)
   and hosted Linux app sessions (`--remote`) on approved Linux `stim serve`
   workers under `build` and `device-host` approvals (LLP 0009 / LLP 0010),
   including headless Xvfb / Wayland display capture support for GUI verification.
