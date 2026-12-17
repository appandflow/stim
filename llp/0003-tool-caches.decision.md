# LLP 0003: Caches of tools Stim does not own

**Type:** Decision
**Status:** Active
**Systems:** Cleanup
**Author:** Janic Duplessis / Claude
**Date:** 2026-11-12
**Related:** LLP 0001, LLP 0002, LLP 0006

## What rung 9 clears

Rung 9 empties caches Stim does not own, each through the tool's own command
and only while no process of that tool runs: `npm cache clean --force`,
`yarn cache clean`, `pnpm store prune`, `bun pm cache rm`,
`pod cache clean --all`. npx's package folders, Yarn 2 and later's global
cache, Gradle's
`modules-2`, `transforms-N`, `<version>/transforms` and `build-cache-N`, the
SwiftPM cache and Xcode's `DerivedData/CompilationCache.noindex` have no clean
command Stim can run, so Stim renames
each aside on the same volume and deletes it, only while no Stim build lock or
build slot is live or unresolved. Android system images no AVD uses go
next, under the same rules (System images no AVD uses). Android NDKs,
`~/.cache/exact`, Bun's cache while its global store is used, and a second
pnpm store beside known checkouts are reported with the command that removes
them, never deleted.

The rules below answer a question the maintainer asked on 2026-11-11: "Can
critical also delete caches stim dont own (maybe just if it is unable to free
enough space? or the cache is getting really big?)". The question approves
nothing by itself; the choices below record what was decided.

## Xcode's compilation cache goes with rung 9

Xcode's own `DerivedData/CompilationCache.noindex` is a cache Stim does not
own: Stim's builds compile with Stim's shared compilation cache under
`$STIM_HOME` (LLP 0028), and this folder fills only from Xcode builds outside
Stim. So rung 3, which empties the caches Stim registered, lists it as
report-only and never empties it. Rung 9 removes it whole, under the rules
below and only while no `xcodebuild`, Xcode build service, `swift-frontend` or
Xcode app process runs.

Reason: rung 3 emptied it with no check for an Xcode build in flight, since
only Stim's own builds take the claim that guards a cache it empties (#6461).
Rung 9 is where caches of other tools go, last and only while their tool is
idle, which still frees it at critical as LLP 0001 asks of everything Stim can
delete.

Chosen by the implementer of #6461, not the maintainer.

## npx packages

npx keeps each package it runs in `<npm cache>/_npx/<hash>`, which
`npm cache clean --force` does not touch; that command empties only
`_cacache`, so the npm row counts only `_cacache`. Rung 9 removes every
`_npx/<hash>` folder that no running command line names, and checks again just
before it removes them. A running npx package usually names its folder in its
command line (`node <cache>/_npx/<hash>/node_modules/.bin/<bin>`). The rung
does not wait for every npm process to exit, because an MCP server started
with npx runs as `npm exec` for as long as its client does.

A process that sets its title hides that path, as stimd does. So the rung never
removes the folder that holds the running Stim's own code: the entry of the
process that acts and the module it runs, which is stimd's code when stimd runs
the pass. And while an `npm exec` or `npx` process runs with no process under
it naming an `_npx` folder, its folder cannot be told, because the package is
still installing or its process rewrote its title. The rung then keeps every
npx folder for that pass and says why.

There is no age threshold. A folder's modification time is when npx installed
the package, not when it last ran, so age does not tell a stale folder from
one used every day. The next `npx` run downloads the package again.

Not handled: an `npx` that starts after the last check, while the rung removes
folders, can lose its folder and fail once. That needs a critical disk and an
npx start in the same moment, and a retry fixes it. A process that rewrote its
title and whose `npm exec` parent has exited, such as the stimd of another Stim
home started through `npx stim`, can lose its folder too.

Maintainer decision: "Start work on all those, as well as any bugs that causes
disk space that should be reclaimable", 2026-12-17 (#7447, from the disk audit
#7437). The rules above were chosen by the implementer of #7447.

## Bun's install cache

Rung 9 runs `bun pm cache rm` while no `bun` or `bunx` process runs. That
command also removes Bun's global store, `links/` in the cache, which installed
checkouts symlink `node_modules` into, and prints that each such project needs
`bun install` again. So while `links/` holds anything, rung 9 only reports the
cache with the command and never runs it. It reads `links/` again just before
it runs the command.

Maintainer decision: "Start work on all those, as well as any bugs that causes
disk space that should be reclaimable", 2026-12-17 (#7448). The report-only rule
was chosen by the implementer of #7448.

## Yarn Berry's global cache

Yarn 2 and later keep archives in `<global folder>/cache`
(`YARN_GLOBAL_FOLDER`, else `~/.yarn/berry`, `$XDG_DATA_HOME/yarn/berry` or
`%LOCALAPPDATA%\Yarn\Berry`). `yarn cache clean` run from the home folder
empties it only when that `yarn` is Yarn 2 or later; Corepack's default outside
a project is Yarn 1, which never touches it. So Stim renames it aside and
deletes it itself, before the `yarn cache clean` row, while no `yarn` process
runs. Each row then counts what it frees. The rest of the global folder stays.
Projects with Plug'n'Play that read from the global cache need `yarn install`
afterwards, as they did whenever a Yarn 2 or later `yarn cache clean` ran; the
gc row says so.

Maintainer decision: "Start work on all those, as well as any bugs that causes
disk space that should be reclaimable", 2026-12-17 (#7449). The rules above were
chosen by the implementer of #7449.

## A second pnpm store

`pnpm store prune` prunes only the store the `pnpm` on the PATH uses. A
`.pnpm-store` folder in the parent folder of a known project is reported with its size and `rm -rf`, never deleted: projects
Stim does not know, or a `store-dir` setting, can use it, and that cannot be
ruled out cheaply.

Maintainer decision: "Start work on all those, as well as any bugs that causes
disk space that should be reclaimable", 2026-12-17 (#7450). The report-only rule
was chosen by the implementer of #7450.

## System images no AVD uses

Rung 9 removes an installed Android system image that no AVD's
`image.sysdir.1` names, with the SDK's own `sdkmanager --sdk_root=<sdk>
--uninstall <package>`. When the SDK has no `cmdline-tools/latest/bin/sdkmanager`,
Stim renames the package directory aside and deletes it, as it does for a
cache with no clean command. It keeps every image while an emulator,
`avdmanager` or `sdkmanager` process runs, and while the inventory reports
any notice or an AVD whose system image it could not read, since an AVD it
missed may use one. It reads the AVDs from the roots the environment names
(`ANDROID_AVD_HOME`, `ANDROID_USER_HOME`, `~/.android/avd` and the rest of
`avdStorageRoots`); an AVD outside them looks unused.

Reason: an image is 2 to 4 GB that `sdkmanager` downloads again when an AVD
needs it, and Stim installs the image an AVD it creates needs. So, like the
caches above, it goes only at critical, when nothing cheaper is left.

Maintainer decision: "Start work on all those, as well as any bugs that causes
disk space that should be reclaimable", 2026-12-17 (#7468). The rules above
(critical only, the process check, keeping every image when an AVD cannot be
read, the directory fallback) were chosen by the implementer of #7468.

## Rung 9 runs only at critical

Rung 9 runs only at the critical level and only after every other rung,
0 to 8 (LLP 0001). The daemon
runs it at most hourly. A `stim gc` that measured critical measures again after
the earlier rungs and runs rung 9 only if the disk is still under the critical
level; an explicit `stim gc --pressure critical` always runs it.

Reason: on a machine that is short because of a person's own files, which no
rung can reclaim, rung 9 at high would empty these caches on every pass. The
next build downloads them again, and the disk is no better. They are shared by
every project on the machine, not only Stim's, so they go only when nothing
cheaper is left.

Chosen in the review of #5514, not by the maintainer, following the question's
"critical" and "if it is unable to free enough space".

## Only on the short volume

Rung 9 clears a cache only when the volume holding it is one of those under the
critical level, measured again after the earlier rungs. `stim gc --pressure
critical` treats every volume as short.

Reason: a full external disk must not empty caches on a healthy internal one.
Clearing them there frees nothing where space is needed.

Chosen in the review of #5514, not by the maintainer.

## Never from a build command

A build-triggered ladder stops at rung 8: the hard-floor pass in the caller
and headroom on the disk owner (LLP 0006). Only independent stim-daemon and
`stim gc` passes run rung 9. It never runs in a scoped home (LLP 0002).

Reason: the build is about to read the Gradle and SwiftPM caches; clearing them
would slow the build that asked for room.

Chosen in the review of #5514, not by the maintainer.

## Links

- Issues: #5492, #5512, #6461, #7447, #7448, #7449, #7450, #7468. Pull request: #5514.
- Code: `packages/stim-cli/src/daemon/ladder.ts` (`unownedRung`),
  `packages/stim-cli/src/stimd/passes/unowned.ts`,
  `packages/stim-cli/src/stimd/passes/system-images.ts`,
  `packages/stim-cli/src/daemon/passes.ts` (`runCommandLadder`).
