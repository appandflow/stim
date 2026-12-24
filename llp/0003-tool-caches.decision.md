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
`pod cache clean --all`, `ccache --dir <dir> --clear` and
`brew cleanup --prune=all`. npx's package folders, Yarn 2 and later's global
cache, Gradle's `modules-2`, `transforms-N`, `<version>/transforms` and
`build-cache-N`, the SwiftPM cache, Xcode's
`DerivedData/CompilationCache.noindex`, Cargo's `registry/src` and
`git/checkouts`, sccache's local cache and React Native's downloads in
`~/Library/Caches/ReactNative` have no clean command Stim can run, so Stim
renames each aside on the same volume and deletes it, only while no Stim build
lock or build slot is live or unresolved. Android system images no AVD uses go
next, under the same rules (System images no AVD uses). `~/.cache/exact`,
Bun's cache while its global store is used, a second pnpm store beside known
checkouts, React Native's `spm-artifacts` and
`~/Library/Caches/sentry-react-native` are reported with the command that
removes them, never deleted. Rung 9 also removes the toolchain versions no
known project uses, from high (see "Toolchains no known project uses").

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
below and only while no Xcode build or test runs (see "Only an Xcode build or
test holds Xcode cleanup").

Reason: rung 3 emptied it with no check for an Xcode build in flight, since
only Stim's own builds take the claim that guards a cache it empties (#6461).
Rung 9 is where caches of other tools go, last and only while their tool is
idle, which still frees it at critical as LLP 0001 asks of everything Stim can
delete.

Chosen by the implementer of #6461, not the maintainer.

## Xcode DerivedData goes by age

A project folder in Xcode's DerivedData (`<Name>-<28 letters>`) is regenerable
build data, and Stim's own builds never write there. Ladder rung 6 deletes one
whose `info.plist` names a workspace gone from a mounted volume, the folders
the Storage report already lists, once unused for `maintenance.olderThanDays`.
Under disk pressure it deletes any project folder unused for the pressure-scaled
build-output staleness age: 2 hours at `high` and 2 minutes at `critical` (while
`idle.dormantDays` is non-zero). Use is the newest change to the folder, its
`info.plist`, which Xcode rewrites when it opens or builds the project, and
`Logs/Build`. Nothing goes while an Xcode build or test runs (next section).
Right before each folder goes, Stim lists the processes and reads its use
marks again, since measuring the folders first can take minutes; it stops at an
Xcode build or test and keeps a folder used since planning.
Each folder is renamed aside on its volume and then removed, so Xcode never
sees a half-deleted folder; a folder left aside by an interrupted removal goes
on the next run. Shared folders such as `ModuleCache.noindex` keep their rung 9
rules.

Reason: on the audited Mac DerivedData held 941 project folders, 11.6 GB
private, mostly of agent worktrees long removed (#7401, #7437). An aged folder
of a project that still exists is not clearly stale, so it waits for disk
pressure rather than going in the daily sweep.

Maintainer decision: "Start work on all those, as well as any bugs that causes
disk space that should be reclaimable", 2026-12-17, on #7401. It approves the
work; the two thresholds and the high level for live projects were chosen by
the implementer of #7401.

## Only an Xcode build or test holds Xcode cleanup

DerivedData project folders, Xcode's test clones (LLP 0013) and Xcode's
compilation cache go only while no Xcode build or test runs. That is an
`xcodebuild`, a `swift-frontend`, `clang` or `ld` whose command line writes into
a DerivedData folder (what a build in the Xcode app runs), or an `xctest`. The
`xcodebuild -license check` that Xcode's `git` and `xcrun` shims run on every
call, which `ps` lists as `(xcodebuild)` while it exits, does not count. The
Xcode app, its build service (`XCBBuildService`, `SWBBuildService`) and
`SourceKitService` stay up while a project is open, and index jobs
(`-index-file`) run while nothing builds, so none of them holds cleanup.

A project open in Xcode keeps its DerivedData through its use marks: Xcode
rewrites `info.plist` when it opens or builds the project, and a folder goes
only once unused for `idle.dormantDays` or longer, checked again right before
it goes. A clone a test run uses is booted, so it never qualifies.

Reason: every folder Stim deletes here sits under
`~/Library/Developer/Xcode/DerivedData`, so a compiler that writes elsewhere
cannot be using it. Requiring that path keeps Cargo, node-gyp and `clangd`
from holding Xcode cleanup.

Maintainer decision: "dont block anything if xcode is opened", 2026-12-17,
recorded on #7463. The process set was chosen by the implementer of #7463.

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

An installed Android system image that no AVD's `image.sysdir.1` names is
reclaimed using the same pressure-scaled staleness ages as unused iOS simulator
runtimes (#7508): `normal: max(olderThanDays, 14 days)` (daily age sweep),
`high: 3 days` (rung 9), and `critical: 1 day` (rung 9), measured from the
image directory and SDK metadata (`package.xml`, `source.properties`)
`birthtime`/`mtime`. Each image is removed with the SDK's own
`sdkmanager --sdk_root=<sdk> --uninstall <package>`. When the SDK has no
`cmdline-tools/latest/bin/sdkmanager`, Stim renames the package directory aside
and deletes it, as it does for a cache with no clean command. It keeps every
image while an emulator, `avdmanager` or `sdkmanager` process runs, while
`maintenance.olderThanDays` is 0, and while the inventory reports any notice or
an AVD whose system image it could not read, since an AVD it missed may use
one. It reads the AVDs from the roots the environment names (`ANDROID_AVD_HOME`,
`ANDROID_USER_HOME`, `~/.android/avd` and the rest of `avdStorageRoots`); an
AVD outside them looks unused.

Maintainer decision: "I wonder if we should simplify some rules where disk
pressure just changes how recently used things that are going to be deleted can
be. So if we take old runtimes for example, lets say at normal pressure we
delete after 14 days, high 3, and critical 1", 2026-12-18, quoted on
[#7508](https://github.com/appandflow/stim/issues/7508#issuecomment-7850351873).

Maintainer decision: "Start work on all those, as well as any bugs that causes
disk space that should be reclaimable", 2026-12-17 (#7468).

## Native build caches go with rung 9

Maintainer decision: "Start work on all those, as well as any bugs that causes disk space that should be reclaimable", 2026-12-17
(on #7400, #7453, #7454, #7455 and #7456, for the caches the disk audit #7437 found).
The decision approves the work. The rules below are the implementer's, not the
maintainer's.

- The caches join rung 9 under the rules in force: critical only, and only
  while their tool is idle. They have no rung or setting of their own.
- ccache clears through `ccache --dir <dir> --clear`, with the directory Stim
  measured. Stim's own ccache and sccache live under `$STIM_HOME`, so the
  defaults these entries name fill only from builds outside Stim.
- Cargo loses only the extracted `registry/src` and `git/checkouts`. Cargo
  re-creates them offline from `registry/cache` and `git/db`, which stay. The
  entry is kept while a `cargo` or `rustc` process runs.
- sccache has no clear command. Any running `sccache` keeps its cache, Stim's
  own server included, because a command line does not show which directory a
  server uses. A server exits after its idle timeout.
- `brew cleanup --prune=all` runs with `HOMEBREW_NO_AUTOREMOVE=1`, so it never
  uninstalls a formula. It still removes outdated versions of installed
  formulae, as Homebrew's own periodic cleanup does.
- React Native's tarballs go. `spm-artifacts` and Sentry's
  `~/Library/Caches/sentry-react-native` are only reported: a React Native
  SwiftPM setup and `pod install` link app builds into them, so deleting them
  breaks the next build until that setup runs again.

Reason: these are regenerable caches of tools Stim's builds and agents use, and
rung 9 already holds the rules for emptying other tools' caches safely.

## Rung 9 runs only at critical

Update (#7508, heading kept for `@ref` link stability): Rung 9's external tool
caches and unused Android system images now run at both **high** and
**critical** disk pressure after rungs 0 to 8 when the volume is still below its
target, stopping early at `high` once free space clears the high target. The
stim-daemon paces `high` and `critical` rung 9 sweeps on separate hourly clocks
(`unowned high` and `unowned`) so a `high` sweep never blocks an immediate
`critical` escalation. `stim gc --pressure high` and `stim gc --pressure
critical` always run rung 9 for that level. Report-only caches stay at
`critical`. A cache whose clean failed or freed nothing rests for a day (LLP
0001, A cleanup that freed nothing rests for a day).

Maintainer decision: "Can we try moving more things to high pressure instead of
waiting for critical", 2026-12-18, quoted on
[#7508](https://github.com/appandflow/stim/issues/7508#issuecomment-7850351873).

Maintainer decision: "Basically stuff that we cant track age, or age doesnt
make sense can stay pressure based only", 2026-12-18, quoted on
[#7508](https://github.com/appandflow/stim/issues/7508#issuecomment-7850351873).

Historical note: #5514 originally gated rung 9 to critical only; #7508 promotes
external caches and unused Android system images to high when the volume is
below its volume-scaled free-space target.

## Toolchains no known project uses

From high, rung 9 first removes the Node versions under nvm
(`$NVM_DIR/versions/node`), the rustup toolchains and the Android NDKs
(`<sdk>/ndk/<version>`) that nothing on the machine names. It keeps:

- the version each project Stim knows, registered or discovered, pins: for
  Node the newest installed version matching `.nvmrc`, `.node-version`,
  `.tool-versions` or `volta.node`, as Stim picks it for Metro; for Rust the
  toolchain `rust-toolchain` or `rust-toolchain.toml` names, searched upward
  as rustup does; for the NDK each `ndkVersion` its Android Gradle files,
  `android.ndkVersion` in `gradle.properties`, its version catalog or React
  Native's `gradle/libs.versions.toml` names;
- the version an nvm alias resolves to, rustup's default toolchain and its
  directory overrides;
- a version a running process uses, by its command line or the executables
  and libraries it has open (`lsof -d txt` on macOS, `/proc/<pid>/exe` on
  Linux); every version while processes cannot be listed;
- a Node version whose `lib/node_modules` holds global packages besides `npm`
  and `corepack`, or cannot be read;
- every version of a tool while a file that may name one (a known project's
  pin file, an nvm alias, rustup's `settings.toml`) exists but cannot be
  read, a known project is missing from a volume that is not mounted, or no
  Stim config lists the projects.

A rustup toolchain goes through `rustup toolchain uninstall`. A Node version
and an NDK are renamed aside and deleted like the caches above, while no Stim
build runs: `nvm uninstall` is a shell function only a shell that sourced nvm
has, and `sdkmanager` needs Java and the command-line tools, which a daemon
often lacks; both only delete that directory. Just before each removal Stim
lists command lines and open executables again and keeps a version a process
started using since the survey. Each removal shows in
`stim gc --dry-run` as a `clean-tool-cache` action. A version goes only while
its volume is still short, and the step stops once the level clears. The
daemon runs this step at most hourly, on its own clock, so a pass at high does
not delay the critical caches. Windows is not swept.

Reason: on a maintainer Mac on 2026-12-17, 22 nvm versions held 9.8 GB, six
NDKs 16.3 GB and rustup kept `1.97` beside `1.97.0`, while the known projects
used a few of each (#7437). Every removed version comes back by downloading
it: `nvm install`, rustup installs a toolchain a `rust-toolchain` file names
on first use, and the Android Gradle plugin downloads the NDK a build needs.
`nvm install` does not bring back a Node version's global packages, which is
why a version that holds any is kept.
Unlike the caches, a removed version does not come back on every build, so
it does not wait for critical.

Maintainer decision: "Start work on all those, as well as any bugs that causes
disk space that should be reclaimable", 2026-12-17, on #7441, #7442 and #7443.
It approves the cleanup, not the rules below, which the implementer of #7441
chose:

- High, after rungs 0 to 8, rather than critical; no new setting and no age
  gate, because nothing records when a version was last used.
- A project whose NDK version only its uninstalled dependencies name (React
  Native's Gradle plugin with no `node_modules`), or a native Android project
  with no `ndkVersion`, pins no NDK: the Android Gradle plugin downloads one
  when it builds. Counting them as unknown would keep every NDK on a machine
  with dormant worktrees.
- A known project gone from a mounted volume pins nothing.
- A Node version that holds global packages besides `npm` and `corepack` is
  kept, even when nothing else names it; a person removes it with
  `nvm uninstall`.
- `engines.node` pins nothing: it states a range, and neither nvm nor Stim
  picks a version by it. A version only `RUSTUP_TOOLCHAIN` or `+toolchain`
  names is not seen.

## Only on the short volume

Rung 9 clears a cache only when the volume holding it is below the active rung's
pressure level (`high` or `critical`), measured again after the earlier rungs.
`stim gc --pressure high|critical` treats every volume as short.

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

- Issues: #5492, #5512, #6461, #7400, #7441, #7442, #7443, #7447, #7448, #7449, #7450, #7453, #7454, #7455, #7456, #7468. Pull requests: #5514, #7462.
- Code: `packages/stim-cli/src/daemon/ladder.ts` (`unownedRung`),
  `packages/stim-cli/src/stimd/passes/unowned.ts`,
  `packages/stim-cli/src/stimd/passes/system-images.ts`,
  `packages/stim-cli/src/stimd/passes/toolchains.ts`,
  `packages/stim-cli/src/daemon/passes.ts` (`runCommandLadder`).
