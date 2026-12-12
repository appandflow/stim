# LLP 0036: Windows desktop apps (`stim windows`)

**Type:** Decision
**Status:** Active
**Systems:** CLI, Core state, Claims
**Author:** Janic Duplessis / Antigravity
**Date:** 2026-12-12
**Related:** LLP 0007, LLP 0009, LLP 0010, LLP 0017, LLP 0020

## `stim windows` mirrors the owned desktop app supervisor model

`stim windows` builds, stages, and launches a native Windows desktop application
(.NET, Cargo, or an explicit `windows.buildCommand` + `windows.executable`) inside
the workspace's `$STIM_HOME` runtime directory (`windows/app/`). Staging copies the
executable and sibling runtime files (`.dll`, `.json`, `.pri`, `Assets/`, `runtimes/`)
out of the project's build output directory so running the app does not hold Windows
file locks against subsequent rebuilds.

Like `stim macos` (LLP 0017), `stim windows` launches the staged executable through a
per-workspace supervisor (`windows-run`) that:

- Runs the app inside a Windows Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`,
  no breakaway) via `spawnWindowsJob` so `stim stop` terminates the entire process
  tree and waits for job-wide drain (`QueryInformationJobObject`) before releasing
  the workspace's exclusive Windows runtime claim (`windows/runtime.lock`).
- Pipes stdout and stderr line-by-line into `windows.ndjson` and records exit codes
  (marking unexpected non-zero exits with `windows_app_crash`).
- Supports `--configuration <Debug|Release>` (default `Debug`), `--plan --json`,
  and `windows.*` settings registered in `packages/core/state/settings-registry.ts`.

## Maintainer decision

Maintainer decision: "Actually stim doesnt have windows app support does it? Is it smt u coils build first" / "So might need remote build and remote apps for windows right?" / "Anyway cool project to build for stim at same time, feel free to go for it and usr vm on aws id neexex", 2026-12-12 ([#7303](https://github.com/appandflow/stim/issues/7303)).

Maintainer decision: "1. good" (approving `stim windows` with `--configuration` defaulting to `Debug`, `--plan`, `--json`, `--remote`, `--remote-build`, and `.stim.json` settings `windows.product`, `windows.buildCommand`, `windows.executable`, `windows.arguments`, `windows.remote`), 2026-12-12 ([#7303](https://github.com/appandflow/stim/issues/7303), [#7311](https://github.com/appandflow/stim/pull/7311#issuecomment-7655771139)).

## Phasing

1. **Phase 1 (this change):** Core `windows.*` settings & state, `stim windows` local
   build/stage/supervise/stop/status/plan/guide support with Windows Job Object
   containment.
2. **Phase 2 (stacked follow-up):** Remote Windows build offload (`--remote-build`)
   and hosted Windows app sessions (`--remote`) on approved Windows `stim serve`
   workers under `build` and `device-host` approvals (LLP 0009 / LLP 0010).
