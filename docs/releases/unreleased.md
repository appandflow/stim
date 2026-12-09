# Unreleased

## Removed (breaking)

- **stim 2: the hosted device request and session types in the `stim` API are unions.** `HostedDeviceOfferRequest`, `HostedDeviceRequest` and `HostedDeviceSession` are now discriminated by `platform`, so a selector that does not belong to a platform (a `systemImage` on an iOS request) no longer type-checks. The wire format is unchanged. [#7209](https://github.com/appandflow/stim/issues/7209)

## Changed

- **Critical disk cleanup can remove large dependency trees from idle linked worktrees.** Rung 10 takes marked `node_modules` or `ios/Pods` trees with fresh private sizes above `disk.criticalDependencyMinGb` (1 GiB by default), dormant worktrees first and then worktrees idle for 2 minutes, largest first in each tier while their volume is still critical. It leaves main checkouts and worktrees in use alone. Dry runs show estimated private bytes, and acting runs record the volume's actual gain. [#7189](https://github.com/appandflow/stim/issues/7189) [#7222](https://github.com/appandflow/stim/issues/7222)
- **The S3 build cache stores gzip-compressed archives and reuses its S3 client.** `@stim-cli/cache-s3` writes build archives as gzip tarballs under `<key>.tgz` and falls back to reading older uncompressed entries without the extension. Scoped clients created with a captured environment are reused until their credentials near expiration instead of opening a new client on every call. Versions before this one sharing the same bucket do not read `.tgz` entries and rebuild instead. [#7147](https://github.com/appandflow/stim/issues/7147)
- **stimd's macOS libuv pool warm-up now runs every 5 minutes instead of every minute.** Each burst still posts 200,000-iteration PBKDF2 jobs so every worker wakes, cutting idle CPU while `daemon_pool_stuck` and the restart still detect a wedge about 10 awake minutes after a burst is posted (now 2 checks; up to 5 minutes more when a job of the burst ended between checks). [#7146](https://github.com/appandflow/stim/issues/7146)
