# LLP 0041: Storage directory

**Type:** Decision
**Status:** Active
**Systems:** Cleanup, Builds
**Author:** Claude
**Date:** 2026-12-23
**Related:** LLP 0001, LLP 0009, LLP 0028

A Mac with a small internal disk had one way to put Stim's large data on
another disk: move the whole Stim home there. The engine, the settings and the
claims then depended on that disk too. macOS can hold an `open` on another
volume until a person answers a dialog, and stimd reads its home before it
listens, so the service hung with nothing to say why
([#7584](https://github.com/appandflow/stim/issues/7584)). `storage.dir`
([#7586](https://github.com/appandflow/stim/issues/7586)) names a directory for
the data Stim can rebuild, and the home stays on the internal disk.

## The layout

`<storage.dir>/stim-storage` holds `build-cache`, `metro-cache.noindex`,
`compilation-cache.noindex`, `ccache.noindex`, `cache/sccache.noindex` and
`build-worker`, under the names they have in the home. A setting or environment
variable for one folder wins over it. The old names of LLP 0028 never existed
there, so a resolver returns the path without reading the directory.

Everything else stays in the home: the engine, settings, approvals, claims,
logs, workspace state and hosted sessions. The claims inside the worker root
move with it, since they guard its areas.

Unset, no path changes, and Stim starts no process and reads no directory for
this setting.

## Build output per home

`stim-storage/workspaces/<home>/<workspace>` holds a workspace's `derived-data`,
`xcode-packages`, `gradle-build`, `plugin-build`, `android-cas`,
`cache-provider` and `js-swap-tmp`. `<home>` is a hash of the home's path. The
claims that guard a build are in the home, so two homes that build one project
must not share its output. The macOS app Stim runs, build logs, results and
offload staging stay in the workspace directory.

Cleanup treats both folders as one workspace: it clears, sizes and removes them
together, under the claims in the home. If the directory is unavailable when a
workspace is removed, its output stays there. Every run creates the workspace
directory before it writes output, so a later `gc` deletes stored output whose
workspace directory is gone.

## A check that cannot block

Only the end of a process ends an `open` that macOS holds, so a child process
reads the directory, with a 10 s limit. A thread keeps its last result and
checks again when it needs the directory and the result is 30 s old. Until a
check passes, that thread reads nothing in the directory synchronously. A
build, a new dev server and a cached test run wait for a new check.

The folder holds a marker file that only `stim settings set storage.dir`
creates. Without it an empty mount point would pass for the storage, and Stim
would fill the internal disk.

## No fallback

While the check fails, builds, new dev servers and offloaded builds refuse with
`STIM_STORAGE_UNAVAILABLE`, cleanup skips the directory, and disk pressure leaves
its volume out. A fallback to the home would fill the small disk the setting
protects. stimd and the server go on, because the state they need is in the
home. The next passing check ends the refusals.

`stim gc` names the directory it skipped, because a silent skip reads as nothing
to clean.

## Changing the directory moves nothing

A build takes each path when a step needs it, and keeps it for that step. A
change during a build can leave finished output in the old directory and store
the app in the new one. If it falls between resolving Swift packages and
compiling, that build fails and the next one resolves them again. The setting
is not pinned, because everything in the directory can be rebuilt and the
claims stay in the home.

A new value starts with empty caches. Cleanup still trims the old caches that
registered in `caches.json`, and build output left in the home. It does not
reach sccache, the worker root or build output in an old storage directory: a
person deletes those. An engine from before this setting ignores it and uses
the home. Moving a home off an external
disk is a documented procedure for a person, not a command: it stops the
service and copies claims and approvals.
