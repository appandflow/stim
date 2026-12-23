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
`compilation-cache.noindex`, `ccache.noindex` and `cache/sccache.noindex`,
under the names they have in the home. A setting or environment variable for
one folder wins over it. The old names of LLP 0028 never existed
there, so a resolver returns the path without reading the directory.

Everything else stays in the home: the engine, settings, approvals, claims,
logs, workspace state and hosted sessions. The build worker root and workspace
build output stay there too until each gets its own change.

Unset, no path changes, and Stim starts no process and reads no directory for
this setting.

## A check that cannot block

Only the end of a process ends an `open` that macOS holds, so a child process
reads the directory, with a 10 s limit. An operation that uses the directory
waits for one check first: a build or its plan, a new dev server, cache cleanup
and an offloaded build or test on its host. No other operation waits, except
that `stim status` gives the check 1 s beside its other reads. stimd and the
server check at start and every 30 s. A pass holds until a newer check fails, so
a read can still block in that window.

The folder holds a marker file that only `stim settings set storage.dir`
creates. Without it an empty mount point would pass for the storage, and Stim
would fill the internal disk.

## One accessor

`storageRoot()` is the only code that reads the setting to find a folder, and
every default cache path comes from it. It gives out a path only when the last
check of that directory passed, and otherwise throws `STIM_STORAGE_UNAVAILABLE`:
while the first check is out, after a failed one, and when the setting is
present but invalid. A caller that can do without the directory, such as
cleanup, treats that error as "skip it". A guard at each read was the
alternative; every new read could miss it. A test fails when other source reads
the setting.

Paths that Stim saved earlier, such as a registration in `caches.json`, do not
come from the accessor. `storageBlocked` decides from their text alone whether
they are in a storage directory that is not the current, checked one. Such a
registration is kept and not read.

## No fallback

While the check fails, builds and new dev servers refuse with
`STIM_STORAGE_UNAVAILABLE`, an offload host refuses the job, cleanup skips the directory, and disk pressure leaves
its volume out. A fallback to the home would fill the small disk the setting
protects. stimd and the server go on, because the state they need is in the
home. The next passing check ends the refusals.

## Changing the directory moves nothing

A new value starts with empty caches, and cleanup trims an old one only while
`caches.json` still lists it: a person deletes the old folders. An engine from
before this setting ignores it and uses the home. Moving a home off an external
disk is a documented procedure for a person, not a command: it stops the
service and copies claims and approvals.
