# Unreleased

## Changed

- **`--no-build-cache` no longer stores its build.** A `stim ios` or `stim android` build made on this machine with `--no-build-cache` removes this machine's cache entry for its key and stores nothing, locally or with a cache provider, so an edit the key does not count, such as one inside `node_modules`, stays out of the cache. A cache provider keeps its copy, which the next build without the flag downloads; with no provider copy that build compiles and stores a fresh one. To keep a suspect provider copy out, set `optimizations.remoteBuildCache` to false. An offloaded build still stores the worker's result, which is built from the lockfile. The maintainer decided this on 2026-12-07. Part of [#6779](https://github.com/appandflow/stim/issues/6779)
