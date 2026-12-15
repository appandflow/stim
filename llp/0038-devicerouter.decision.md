# LLP 0038: Callstack DeviceRouter remote device backend

**Type:** Decision
**Status:** Active
**Systems:** Devices, CLI, Core state
**Author:** Janic Duplessis / Antigravity
**Date:** 2026-12-15
**Related:** LLP 0010, LLP 0013, LLP 0016

## Explicit-only opt-in with mandatory session caps

`devicerouter` is an explicit remote device backend for `stim ios` and `stim android`
(`--remote devicerouter`, `ios.remote=devicerouter`, or `android.remote=devicerouter`).
Stim never falls back to DeviceRouter automatically when local device slots or paired
remote machines are full: cloud sessions are billed immediately on booking, so only an
explicit user selection may start one.

Every `agent-device connect cloud` invocation passes both machine-scoped caps:

- `remote.deviceRouterMaxMinutes` (positive integer, default `15`), passed as `--max-minutes`.
- `remote.deviceRouterMaxUsd` (number `>= 0.01`, default `1`), passed as `--max-usd`.

Both settings live in machine scope only (`packages/core/state/settings-registry.ts`), so
a repository config cannot raise a developer's spend ceiling.

Maintainer decision: recorded in [#7337](https://github.com/appandflow/stim/issues/7337#issuecomment-7746663032) (2026-12-15):
backend name `devicerouter`, explicit-only opt-in with `remote.deviceRouterMaxMinutes`
(default `15`) and `remote.deviceRouterMaxUsd` (default `1.00`) and no automatic fallback,
relying on local `agent-device auth login` or `AGENT_DEVICE_CLOUD_API_KEY`.

## Authentication, isolation, and lifecycle

Stim requires `agent-device` 0.22.4 or later and checks `agent-device auth status --json`
before booking (treating an expired CLI session as unauthenticated). Stim always passes
`--no-login` to `connect cloud` so headless runs fail closed instead of opening an
interactive OAuth browser flow.

Stim leaves `AGENT_DEVICE_STATE_DIR` untouched for `devicerouter` runs so the user's
`agent-device auth login` session and installed `@agent-device/router` plugins remain
reachable. Per-workspace isolation is enforced by pinning every command (`connect`,
`install`, `open`, `alert`, `disconnect`, and `stim agent-device`) to a deterministic
per-workspace, per-platform session name `stim-dr-<workspaceId>-<platform>`.

Teardown on `stim stop` and `stim worktree remove` runs
`agent-device disconnect --session <name> --shutdown --json` and never passes `--forget`
automatically: if broker release is unconfirmed, Stim keeps the `remoteDevice` state
record so the user can retry `stim stop` or disconnect manually. DeviceRouter sessions do
not write to the EAS machine ledger and are ignored by EAS session GC sweeps.

## Metro reachability and self-contained builds

Development builds that need Metro reuse Stim's managed public tunnel gate
(`ensureMetroReachable`) and refuse `metro.tunnel=tailscale`, since DeviceRouter cloud
devices are not on the user's tailnet. Self-contained builds (`--release`,
`metroPort === null`) skip Metro reachability and launch directly.

## Code

- [`packages/stim-cli/src/engine/devicerouter.ts`](../packages/stim-cli/src/engine/devicerouter.ts)
- [`packages/stim-cli/src/engine/device-remote.ts`](../packages/stim-cli/src/engine/device-remote.ts)
- [`packages/core/state/settings-registry.ts`](../packages/core/state/settings-registry.ts)
- [`packages/agent-driver-agent-device/plan.ts`](../packages/agent-driver-agent-device/plan.ts)
