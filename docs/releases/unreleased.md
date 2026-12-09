# Unreleased

## Removed (breaking)

- **stim 2: the hosted device request and session types in the `stim` API are unions.** `HostedDeviceOfferRequest`, `HostedDeviceRequest` and `HostedDeviceSession` are now discriminated by `platform`, so a selector that does not belong to a platform (a `systemImage` on an iOS request) no longer type-checks. The wire format is unchanged. [#7209](https://github.com/appandflow/stim/issues/7209)

## Changed

- **`protocol.schema.json` is generated from the protocol types and is stricter.** The published schema now covers every method (it lacked `test.offer`, `test.start`, `test.cancel`, `job.start` and `build.area.drop`) and the `test.output` and `test.exit` events. Responses and events that the old file left as bare objects (workspace and worktree snapshots, `machine`, `environment`, notification targets, setup journals) are described in full, and every object in them is closed to unlisted fields, so a validator built on the old file may now reject payloads it accepted. Requests refuse the values the worker already refused: a `test.start` `dir` outside the checkout, a `build.area.drop` `repo` ending in `.claims`, a React Native artifact query with both `ios` and `android`, a `frames.subscribe` archive target with `physical`, and `build.start` with `macos: null` on a macOS build. The wire format is unchanged. [#7209](https://github.com/appandflow/stim/issues/7209)

- **Critical disk cleanup can remove large dependency trees from idle linked worktrees.** Rung 10 takes marked `node_modules` or `ios/Pods` trees with fresh private sizes above `disk.criticalDependencyMinGb` (1 GiB by default), dormant worktrees first and then worktrees idle for 2 minutes, largest first in each tier while their volume is still critical. It leaves main checkouts and worktrees in use alone. Dry runs show estimated private bytes, and acting runs record the volume's actual gain. [#7189](https://github.com/appandflow/stim/issues/7189) [#7222](https://github.com/appandflow/stim/issues/7222)
