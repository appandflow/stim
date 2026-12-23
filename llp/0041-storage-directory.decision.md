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

## A check with a time limit

Only the end of a process ends an `open` that macOS holds, so a child process
reads the directory, with a 10 s limit. The first use of the directory in a
thread runs that check and blocks the thread for it: one start of a child
process on a healthy disk, the whole limit on a dead one. A process that embeds
Stim and calls its API is blocked for that one check too. Code that does not
need the directory starts no check.

A thread that has to keep answering calls `watchStorage` before it reads
anything else: stimd, the server, their status threads, and `stim status`, which
gives the check 1 s beside its other reads. It checks then and every 30 s, and
never blocks for a check. Native builds, offloaded jobs and a new dev server
await a check as well, without blocking.

The blocking check runs its child from a worker thread while the caller waits
with `Atomics.wait`. `spawnSync` has a time limit too, but it waits until the
child has ended, and a dead disk can keep a killed child from ending.

A pass holds until a newer check fails, so a read can still block in that
window. Storing a finished build runs a new check first, since the disk can go
away during a long build and the store would recreate the folder where the disk
was mounted. When it fails, the build keeps its result and is not cached.

The folder holds a marker file that only `stim settings set storage.dir`
creates. Without it an empty mount point would pass for the storage, and Stim
would fill the internal disk.

## One accessor

`storageRoot()` is the only code that reads the setting to find a folder, and
every default cache path comes from it. It gives out a path only when the last
check of that directory passed, and otherwise throws `STIM_STORAGE_UNAVAILABLE`:
after a failed one, when the setting is invalid or `config.json` cannot be
read, and, in a thread that called `watchStorage`, while the first check is
out. A caller that can do without the directory, such as cleanup, treats that
error as "skip it". A guard at each read, or a check that each caller must
start first, was the alternative; every new read could miss it. A test fails
when other source reads the setting.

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
