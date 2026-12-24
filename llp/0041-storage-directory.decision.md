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

`workspaces/<id of the home>/<workspace>` in it holds the build output of a
workspace.

Everything else stays in the home: the engine, settings, approvals, claims,
logs, workspace state and hosted sessions.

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

## The build worker root

Setting `storage.dir` also writes `server.workerRoot`, as `build-worker` in the
same folder; a new directory rewrites it and unsetting `storage.dir` unsets it.
A root the user chose stays. It is not a default derived from `storage.dir`
because an offloaded build runs the client's Stim: one from before
`storage.dir` would build in the home while stim-server looked, evicted and
revoked in the storage directory. Every version reads `server.workerRoot`.
`server.workerRoot` is written first, so running an interrupted command again
finishes it.

`buildWorkerRoot` uses the accessor when the root is in a folder named
`stim-storage`, and stim-server starts no job while that fails, since an older
client's build has no check of its own.

An offloaded build runs in a Stim home of its own inside the worker root, and
that home has no `storage.dir`. `storageBlocked` therefore does not count a path
under `stim-storage/build-worker`: it would call every file of that build
unavailable. Those homes are not in the machine's list of Stim homes either, as
those under `~/.stim` are not. The project scan never enters a folder named
`stim-storage`, so a client's checkout there is not taken for the user's.

Everything in stim-server that deletes from the worker root takes the root from
`buildWorkerRoot`. While the directory cannot be used, stim-server sees no
areas: eviction, the removal of a revoked client and the expiry of kept bundles
do nothing, and a client's request to drop an area is answered with the reason.
A revoked client stays recorded until its folder is deleted, so a later pass
removes it. `gc` stops no Gradle daemon meanwhile, because it cannot tell which
ones an offloaded build uses.

After a change of the setting, stim-server looks only at the new root. Nothing
moves or deletes the old one, also when a client with an area there is revoked:
checkouts bake absolute paths into their build output (LLP 0028), so a moved
area would not work, and the old directory may belong to another Stim home by
then. A person deletes it.

## Build output per workspace

`workspaceOutputDir` is the one rule for where build output goes: the
workspace directory, or its folder in the storage directory. That folder holds
`derived-data`, `xcode-packages`, `gradle-build`, `plugin-build`,
`android-cas`, `cache-provider`, `js-swap-tmp` and `macos/build`. The staged
macOS app stays in the home, since it can run while the disk goes away.

The claims that protect the output stay in the home. Two homes hold separate
claims on one project, so each home has a folder of its own, named by
`workspaceId` of its path. The path is not resolved: a home that is a link and
later a real folder at the same path keeps its folder.

Output that an earlier build left in the home is not moved. Sizes and cleanup
cover both places, under the claims that covered the home. An engine from
before this rule builds in the home under the same claims and does not see the
stored output.

Removing a workspace deletes its stored output too. When the directory cannot
be used, the removal succeeds, says that the output stays, and writes
`removed-outputs/<workspace>.json` in the home. A later `gc` deletes that
folder, under the claim of the workspace, while the workspace has no
`workspace.json`. Making the workspace again deletes the record.

`gc` never concludes from a missing workspace folder that stored output is
left over. A fresh, half-copied or unreadable home would look as if every
workspace were gone. A leftover folder without a `workspace.json` proves no
removal either, so `gc` deletes that folder and leaves the stored output.
Without a record no stored output is deleted, and with one none is deleted
while the `workspaces` folder of the home cannot be read. The cost: output of a
workspace that an older engine removed, or whose folder was
deleted by hand, stays until a person deletes it.

## Changing the directory moves nothing

A new value starts with empty caches and build output. Cleanup trims an old
cache only while `caches.json` still lists it, and never build output in an old
directory: a person deletes the old folders. An engine from
before this setting ignores it and uses the home. Moving a home off an external
disk is a documented procedure for a person, not a command: it stops the
service and copies claims and approvals.
