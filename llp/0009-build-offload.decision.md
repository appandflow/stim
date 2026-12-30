# LLP 0009: Build offload and worker services

**Type:** Decision
**Status:** Active
**Systems:** Builds, Server, Engine, Signing
**Author:** Codex
**Date:** 2026-11-12
**Related:** LLP 0007, LLP 0008, LLP 0010, LLP 0014

## Worker-side approval

stim-server's `build` capability lets another approved network machine run its project code on this machine to build. The requesting machine
makes a setup ticket (Stim Desktop's Add Machine flow, or `stim remote add`
or `stim doctor --fix`, which print the command), and a person approves it by running
`stim setup` on the worker with the ticket in `STIM_SETUP_TICKET`.
Running setup is the worker-side approval: a person on the
worker approves the key holding one ticket, once per capability, until one
expiry, with a per-grant Y/n confirmation (Enter approves) in
a terminal (`--yes` otherwise). Stim Desktop on the worker is the other
approver: the person pastes the setup command there, and the server Desktop
started runs the same setup in process (`desktop.setup.subscribe`), asking
each grant through `desktop.setup.answer` instead of the terminal, and
refuses rather than install or change a service, Stim Host or a route. Only
the connection that proved Desktop's private bootstrap key may call either;
another machine, a paired client, an SSH session and any other local client
get `forbidden` on those methods. The terminal command, `--yes` included,
approves as before. An SSH-driven run is not offered. Setup
never enables Funnel or changes TCC. There is no pairing code for build, and
`stim pairings grant` never grants it.
It never comes with `read` or `control`. Build clients live in
`server/build-clients.json`, apart from `devices.json`. The client names its
remote machines in `remote.machines` and pins each one's stim-server key in
`build-machines.json`; a worker that cannot prove that key is refused.

Running a project build grants the client code execution on the worker. A worker-side approval makes that grant explicit. Viewing another server’s workspaces and placing builds on a worker are different relationships, even when both appear in the same Connections view. A setup ticket reaches the worker through the person approving it, so an unknown key cannot add pending requests by dialing the server. [Capability split](https://github.com/appandflow/stim/pull/1809), [Worker-side Desktop approval](https://github.com/appandflow/stim/pull/5120).

## Placement and fallback

`remote.build` places iOS simulator, Android emulator and macOS SwiftPM Debug
and Release builds. Use `local`, `auto`, `remote`, `remote-only` or one machine.
`auto` prefers the eligible local machine while it has capacity. `remote`
prefers workers. Automatic placement skips members in
`remote.buildPoolDisabled`. A fresh build needs a free slot and, when the worker
reports its load, load below `server.maxLoadPerCore`. Use the client's limit
when the worker does not report a limit. In `auto`, a worker with unknown load
can take a build when local is disabled or every local slot is busy.
A matching completed artifact ranks before fresh build offers and skips
build capacity checks. For a fresh build, prefer a worker running a job
for this checkout, then one that built this checkout for the requested
platform, then one with the checkout on disk. Reusable dependencies and a
build of another checkout of the project rank next. Machine order breaks ties. A busy checkout queues even
when the slot or load limit would decline a fresh start. An explicit machine selects only that worker and
bypasses the automatic load filter. `auto` and `remote` fall back after an offload
failure only while local placement is enabled. `remote-only` and named
placement refuse when remote placement fails. No failure path writes the cache.
On a client without macOS, this machine is never a candidate for an iOS build:
`auto` and `remote` place it on an enabled worker and refuse when none takes it,
`local` refuses before the dev server starts, and `--plan` reports the same decision.
Chosen by the coordinating session for #6441, not by the maintainer.

Explicit selection fixes where a build may run. Automatic selection can
keep development moving when workers are busy or unreachable. An existing
exact artifact saves a build, so it ranks ahead of a cold offer. A worker's
caches (the Stim home with DerivedData, the compilation cache and ccache, the
Gradle home, `node_modules` and Pods) live in its area for one client checkout,
and the client's pnpm store, CocoaPods and SwiftPM caches and uploaded blobs are
shared by that client's areas, so a worker that built the checkout or the
project rebuilds faster than a cold one with the same free slot.
SwiftPM keeps its compilation cache in the area's home, like Xcode. A corrupt
cache is emptied there, never in the machine owner's Stim home
([LLP 0014](./0014-native-builds.decision.md#swiftpm-compilation-cache)).

The worker records each successful build's platform and project id (a hash of
the client's canonical git common directory and the app's path in the
repository, so every worktree of a repository, bare or not, shares it) in
`built.json` in the area, and answers `build.offer` from it. A test leaves
this record in place. After a test the worker verifies manifest content and
executable bits, restores missing or changed entries and removes untracked,
non-ignored files. Unchanged sources keep their timestamps. Ignored output
stays available under the existing install, fingerprint and native transfer
checks. The npm install marker includes the hidden lockfile in node_modules
so a test that prunes dev dependencies invalidates that install. The record goes
with the area when stim-server evicts it, is deleted when the area's home is
replaced for another schema, and is deleted when a build fails on a corrupt
compilation cache, which empties that cache. The worker's own maintenance
passes do not reach an area: discovery skips `server.workerRoot`, and the
compilation-cache and Cargo-target caps act on the worker's home and on
discovered checkouts. A native Xcode or Gradle build on the worker runs the
build headroom ladder (LLP 0006) in its area's home when the volume is short,
and that ladder can empty the home's shared caches, such as the Swift
compilation cache, while it keeps the build's own workspace. That trim, and any
other that empties part of an area, leaves the record in place: the worker
still reports the area warm, and the next build there is slower, never wrong,
since the build is fingerprint-checked.

This ordering supersedes #4321's strict `remote.machines` order for builds;
devices and macOS app hosts keep that order.

Recorded in [#5960](https://github.com/appandflow/stim/issues/5960):

Maintainer decision: "can machines have project afinity so it strongly prefers them since they will very likely have cache for that project or machines be able to advert what cache they have", 2026-11-19

Recorded in [#7602](https://github.com/appandflow/stim/issues/7602):

Maintainer decision: "could we keep 1 per workspace?", confirmed with "Ok", 2026-12-23.

Maintainer decision: "Lets try to have concurrent runs usr the same build worker and just wait. Sincr it has everything setup it is prob fasyer than getting another worker, and usually an agent will only do 1 thing at once", 2026-12-23.

The coordinator interpreted #7602 as applying once placement seeks a worker.
Local-first auto placement stays in effect. A named worker also waits.
After sync, before start, the client polls `area.wait` when the job advertised
`area` in its offer. Each job takes one numbered wait ticket under the
client folder, in arrival order across builds and tests. Only the head may
start when the area is free and the worker has capacity. It takes the
exclusive area claim before a slot. No waiter holds a slot. The client
prints the blocking job and worker on stderr. Closing the connection releases
the ticket, including on Ctrl-C. An unresolved claim refuses with its recovery
instructions. An unreachable worker or lost connection follows the usual
fallback rules. A resident that omits the repository from the job spec or
a job that omits the offer field keeps the previous decline behavior.

A build that cannot run here (`remote-only`, a named machine, or local disabled)
also waits when every machine that could take it is busy: its slots are taken,
its load is at the limit or it runs `server.maxOffloadedBuilds` builds. It ranks
behind every machine with room and waits for a slot as a
[test run](./0020-test-offload.decision.md#test-runs-on-a-worker) does, in the
worker's `build-waits` queue, for at most 90 minutes over all the machines it
tries. Remote builds about to start count against `server.maxOffloadedBuilds`
for the ones behind them. Paused builds and a low
disk still refuse at once.

Maintainer decision: "Stim should wait automatically if no build slots are
available" ([#7589](https://github.com/appandflow/stim/issues/7589)).

[Placement rules](https://github.com/appandflow/stim/pull/4331),
[Remote artifact reuse](https://github.com/appandflow/stim/pull/3594).

## SwiftPM source transfer

Chosen by the implementer for [#7693](https://github.com/appandflow/stim/issues/7693).

For macOS packages the client adds ignored files to the Git-visible checkout
using `swift package describe --type json` for the package and its local path
dependencies inside the repository. It includes their package manifests,
listed sources, target headers and module maps, resource trees and local
binary targets. A target can cover the repository root, so the target path
alone never selects a whole source tree. Ignored `.build`, `DerivedData`,
`node_modules`, `.env` and `.env.*` entries stay out of the transfer.

The client and worker use the same inventory for completed apps. Links that
stay inside a local binary target and lead to its inputs contribute their link
text so a versioned framework can be cached. Other source links still prevent reuse. When the client cannot
describe the package, it reports why, sends only Git-visible files and skips
completed-app caching. The worker may have a newer Swift toolchain that can
build those files. Cancellation still ends the operation.

## Signing files sync like any other file

An offload sends signing files the way it sends every other file: a keystore,
`keystore.properties`, `*.p8`, `*.p12`, `*.mobileprovision` or
`*.provisionprofile` goes when it is tracked, untracked or a gitignored file a
fingerprint source reads, and one under a native tree the fingerprint walks is
hashed on both machines, so the client and the worker compute the same key. No
offload is refused over a file that holds a signing key or password. A signing
file reached through a symlink behaves like any other linked file: a link outside
the project and its install root makes the fingerprint non-portable, and a link
to a gitignored file outside the walked native tree syncs as a dangling link, so
in both cases automatic placement builds that project here and a named machine
refuses. A release variant's worker
still builds any signing config other than `debug.keystore` unsigned
(`packages/stim-cli/shim/android-worker-release.gradle`) and the client signs
it with its `zipalign` then `apksigner` path, because a release key or its
password often lives where the sync cannot reach it, at an absolute keystore
path or in `~/.gradle/gradle.properties`. An environment variable the build
reads, `ORG_GRADLE_PROJECT_*` included, is sent with the job.

Paired build machines are trusted. The filters this replaces left signing files
out of the sync and the fingerprint and refused a release offload over a
password file ([Android signing exclusions](https://github.com/appandflow/stim/pull/5211),
[iOS signing exclusions](https://github.com/appandflow/stim/pull/5224)); their
edge cases, [#6954](https://github.com/appandflow/stim/issues/6954),
[#6955](https://github.com/appandflow/stim/issues/6955) and
[#6956](https://github.com/appandflow/stim/issues/6956), went away with them.

Maintainer decision: "I kinda wonder if its really useful since all machines are considered trusted", then "Can we remove it from builds too? Basically everywhere we sync to remote machine", 2026-12-06.

Maintainer decision: "Accept as is", 2026-12-07, answering whether a signing
file reached through a symlink may stop offloads for that project like any other
linked file, rather than keep a signing-name exclusion for links.

## Exact builds

Exact builds through the Exact plugin, added with `stim plugin add`, whose `ios.offload` does
what this section states (Plugin builds, below). An offloaded Exact
build is keyed by the synced manifest's digest, installed from the fetched
app and never cached; it carries the values of the settings `app.json` `env`
declares that the client's environment, `.env.local` or `.env` sets. Its worker needs Exact's own Bun, Rust
and exact2 for the app's pins, at `~/.exact/exact2/<commit>` or in a folder named like the client's exact2
checkout, reports what it lacks in the offer with commands that fetch the commit from the client's remote, and builds
an app at the repository root in a checkout folder named like the client's; it shares the worker
user's `~/.cargo` and `~/.cache/exact` across clients. The app's relative path to exact2, which its Cargo
manifests use, holds a checkout of the pinned commit inside the build area that shares that checkout's objects (`git
clone --shared`) with a copy of its `node_modules`, never outside the area, in the app, or on one of the area's own entries, and replaced only when the
worker made it; a repository-root app's checkout sits as many folders below the area as that path climbs, and an app in
a subdirectory whose exact2 sits more than one folder above its repository builds on the client.

The Exact plugin requests a frozen install for an app that declares packages in
`package.json`. The transfer leaves out ignored `node_modules`, and exact2's
own packages do not supply imports in the app's Contract. The nearest synced
lockfile up to the repository root selects the install. For `bun.lock` or
`bun.lockb` the worker uses the Bun it verified for the app and includes its
path in the install marker. A missing lockfile fails the install. These choices
for [#6777](https://github.com/appandflow/stim/issues/6777) keep the app's
dependency versions fixed across machines.

For an app that declares native modules, the worker creates a simulator in the build's own Stim home, boots it
through device boot admission, passes it as `EXACT_SIM`, and deletes it through centralized teardown when the build
ends or the job is stopped (a stopped job waits for a creation in progress, LLP 0013); every offloaded build starts by deleting any simulator that home's ledger still
lists, before it can reuse a retained artifact, and
stim-server neither evicts an area nor removes a client's areas while an area's home ledger lists a device.

Exact can run an app on a simulator during the build to resolve native modules, and without `EXACT_SIM` it takes any
booted simulator or boots one itself. An offload has no access to the client's owned simulator, and a simulator kept
in a build area's home would outlive that home when the area is evicted. Exact names each compiler input by its place
under the exact2 directory it runs from, which Bun resolves through links while Cargo reports the linked path, so a link
at the app's path fails the build. [LLP 0014](./0014-native-builds.decision.md#use-fixed-invocations).

## Plugin builds

A project plugin's iOS build goes to a build machine for a plugin added
with `stim plugin add` whose module declares `ios.offload`
(`ProjectPluginIosOffload`). The client plans it with that member, sends the
plugin's project id, npm package, version, pins and the lockfile integrity
`install.json` records in the offer, and the same with the payload and checkout
layout in the build request, with the selected scheme and configuration and
the simulator architecture in `plugin.arch`. It places, judges and falls back
as for an Exact build. The machine's job runs the client's own Stim build
(Run the client build).

Plugins are installed only with `stim plugin add`; the `stim` package ships
none.

Maintainer decision: "lets cancel release and can we first make plugins only installed via npm and not included in stim package", 2026-12-01
([comment](https://github.com/appandflow/stim/issues/6599#issuecomment-7319075520)).
It replaces the 2026-11-30 decision that a build machine built a plugin
shipped with Stim from its own build, with no `plugins` setting there.

The job refuses a request without an integrity as a bad request. A 2.3.0
client, which sends none, runs its own Stim build on the machine (Run the
client build), and that build carries its own copy of the plugin, so the
refusal reaches only a client built from this version on. Refusing it rather
than falling back to the machine's `plugins` setting is a choice of the pull
request for [#6873](https://github.com/appandflow/stim/issues/6873).

A request names an added plugin by its integrity. The job
host reads its own machine's `plugins` setting and takes the entry that
resolved to a `stim plugin add` install of the same package, version and
integrity, building the project type the request names; a directory entry
never matches. Once the job holds its repository area, the host copies that
install folder, `node_modules` included, into the job's own
`fingerprint-work/<job>/plugin` under the plugin store's lock: a
copy-on-write clone where the volume can, else a copy. It waits for that
lock briefly, since `stim plugin add` holds it through npm, and answers
`build-busy` for capacity when the wait runs out. It checks the copy's
record and lockfile against the request and refuses the build when they
differ. The job record's `pluginInstall`, which no request field fills,
names that copy, and the child, whose own Stim home holds no installs, reads
the plugin from it after the same check; a folder that does not match is
refused with the same `add` command as the host's. A `stim plugin add`,
`update` or `remove` on the machine then never changes a running build's
plugin, and the plugin store has no notion of builds. The copy goes when
the job's `fingerprint-work/<job>` does, on every path that removes it,
including the `cleanup-unresolved` command and area eviction.

The host's checks of an offer and of a start load the module from the
install folder itself. An install folder holds one package and version, and
the store deletes it or renames a whole checked install of that version into
its place, so a store change during that load either fails it, which refuses
the request, or checks with another copy of the same version. The start's
check puts the pins and payload that module normalises into the job record,
but the build's code comes only from its own checked copy.

A machine whose owner has no such install answers the offer with a plugin
problem that says what it has, what the commands fix and the commands, loads
no plugin code, and refuses a start with the same text. Without the version,
or with another one, the command is `stim plugin add <package>@<version>`
with the client's version. A healthy install of that version in the store
with another integrity comes first: it is kept, since `add` keeps a healthy
install of the same version and the cause is the npm registry the two
machines install from, and the remedy names
`npm view <package>@<version> dist.integrity` and the client's integrity.
Otherwise, when another accepted `plugins` entry serves the requested
project id, which would make the added install conflict, the remedy removes
that entry first: `stim plugin remove <entry>` for an install, or taking a
directory out of `plugins`. An entry of that version that is not usable,
for a damaged install or a rejected entry, gets the same `add`. The job never runs npm to install plugins: each build machine's owner installs
plugins (synced app dependencies may still install through the app's lockfile,
including `npm ci`).

These remedies, the offer item's `fix`, which says what its commands do when
they do not install what `reason` names, and the per-job copy are choices
of the pull request for
[#6871](https://github.com/appandflow/stim/issues/6871).

Matching an added plugin on integrity as well as version, and the
`package` and `integrity` fields, are choices of the pull request for
[#6871](https://github.com/appandflow/stim/issues/6871), the coordinator's
"same version means version plus lockfile integrity", under the maintainer
decisions "Any package, all features", 2026-12-01
([comment](https://github.com/appandflow/stim/issues/6599#issuecomment-7322769394)),
and "Go with all four", 2026-12-01
([comment](https://github.com/appandflow/stim/issues/6599#issuecomment-7321661814)),
which chose that a build machine's owner installs plugins too and that a job
for a missing or different version is skipped with that command. Two
machines whose npm configurations resolve the same version to different
tarballs, such as a mirror, never match.

The job host loads the module in a new empty folder to check an offer's pins
and list what the machine lacks of the toolchain, and to check a build
request's pins and payload. The build loads it only once the synced project
holds every marker of the plugin outside any built-in project folder
([LLP 0023](./0023-public-api.decision.md#frozen-and-experimental-plugin-kinds)),
in an operation the job's cancellation ends, and runs the sequence of an Exact
build: the project check, the toolchain, the second checkout at the app's
relative path, placed from the checkout `source` names with the rules of Exact
builds, a worker dependency install when the plugin's optional
`dependencies` member requests it, the environment, a probe simulator when `simulator` asks for one, then
`build`, with the request's scheme, configuration and architecture, and
`result`. The build program runs in the worker's own process group, as Exact's
does, so the cleanup rules below cover it. The dependency install has its
own five-minute timeout outside the plugin's 30-second member limit. It
reports `deps-failed`, which the client surfaces as `STIM_DEPS_FAILED` when
placement rules prevent local fallback. Other failures carry `<project id>-tools`, `<project
id>-simulator` and `<project id>-build-failed`. The client reports a machine
that lacks the plugin's toolchain with the problem code `plugin`, naming the
plugin's project type (`Exact's`) in the remedy. The published
`OffloadProblem.code` still lists `exact`, which nothing produces since Exact
moved into its plugin; removing it narrows a published union and needs
a `STIM_API_VERSION` bump, so it stays for now, a choice of the pull request
for [#6738](https://github.com/appandflow/stim/issues/6738).

A plugin loaded from a directory always builds on the client. Its code would be
code the machine's owner never chose, and the machine has no copy of it. The
`offload` member, its required members and defaults, the empty folder, the
lookup by project id and version, the `plugin.arch` field, the problem code
`plugin`, and keeping directory plugins on the client are choices of the pull request for
[#6741](https://github.com/appandflow/stim/issues/6741).

## Run the client build

An offloaded build runs
the client's exact Stim build on the worker: the worker's stimd answers
`job.start` by running that build's `dist/cli.mjs __job offload-build` (or
`offload-probe` for an offer) from its engine store with a Node that meets the
build's `engines`, fetching a published release from npm, or taking a build
from a checkout or `stim engine use <path>`, which the client packs, only while
`server.acceptClientBuilds` is `true`. stimd passes each Noise message of the
connection to the job as one frame (a 4-byte big-endian length, then the
message's type byte and body) and each frame the job writes back as one
message, and parses neither. A closed connection ends the job's stdin. An
unexpected disconnect leaves it open for `job.start {attach}` during the
detach grace period. An ordinary client cancellation closes its connection.
On server-side stop, shutdown or revocation, the server ends stdin and sends
SIGTERM off Windows, with a timed hard-kill fallback. On Windows, EOF gives
the job a chance to cancel its build because Node implements SIGTERM there
with `TerminateProcess`. This spawn and framing are frozen.

The build id names a build by the top-level `*.mjs` files of its `dist`. A
build holds no plugin files, so the engine store seals it by build id alone.
Builds 2.2.0 and 2.3.0 shipped plugins under `dist/plugins/` with a
`dist/shipped-plugins-digest.mjs` their build id hashed; each one's own
self-test checks that digest when a newer resident installs it, so the
resident no longer recomputes it.

A build sealed in the engine store reports the build id recorded in its
`.stim-manifest.json` instead of hashing `dist` on every command, after
checking that `dist` is still a directory, that the tree's folder is named
by that id, and that the tree is a direct child of the engine store root.
Sealing still hashes `dist` so a copied manifest cannot carry over. A tree
with no manifest, or a copy rebuilt elsewhere under the same folder name (or
any other tree outside the engine store root, such as a development checkout
or a plain npm install), hashes `dist`.

Executing the client’s version keeps a worker update from changing the build recipe or forcing an otherwise eligible run back to the client. The resident server carries frames across versions while the job interprets its own protocol. [Exact client jobs](https://github.com/appandflow/stim/pull/5373), [Engine integration](https://github.com/appandflow/stim/pull/5380).

## Node versions of client and worker

A React Native or Expo worker evaluates the fingerprint with the project's
pinned Node, or else the Node running its Stim, as the client does, and a
different Node major.minor does not refuse the build. The worker still refuses
with `fingerprint-runtime` when it cannot identify its runtime or when its
evaluator shims or the project packages that evaluation loads differ from the
client's. The fingerprint comparison is the gate: the worker builds and stores
an artifact only under a fingerprint it recomputed equal to the client's. When
the fingerprints differ and the Node versions differ, the `fingerprint-mismatch`
refusal names both; it calls Node the likely cause only when every differing
source is a `config` or `autolinking` row, which Stim produces by running project
JavaScript, and pod install or prebuild rewrote no synced file, else it notes
the versions without blaming them. The worker does not look for an installed
Node matching the client's. Both machines take the pin from the app directory
or the nearest directory above it up to the repository root, where Metro and
the worker's dependency install find it, so a monorepo's root `.nvmrc` selects
the Node that evaluates as well as the one that installs
([#6459](https://github.com/appandflow/stim/issues/6459)).

Recorded in [#5812](https://github.com/appandflow/stim/issues/5812):

Maintainer decision: "lets do 2 and 3", 2026-11-16

Maintainer decision: "is it expensive to do 2? If not do it, if it is lets just skip and wee'll just rely on fingerprint check", 2026-11-16

Maintainer decision: "On figerprint mismatch could we know node version is the cause of mismatch and just warn there", 2026-11-16

Option 2, the worker running an installed Node of the client's version for an
unpinned project, was skipped as not cheap: the evaluator, the dependency
install marker and the build's own `node` invocations each choose their Node
separately. The fingerprint does not hash the Node version, so two machines on
different Node versions can compute the same one (an Expo SDK 58 app did under
Node 22.22 and 24.22), and refusing them up front sent such builds back to the
client. The worker's first evaluation reports a differing source through the
same `fingerprint-mismatch` refusal, with the sources named. A Node difference that leaves the fingerprint equal but changes the built
app is not caught; the build's own project JavaScript (prebuild's config
plugins, autolinking in pod install and Gradle, Xcode's script phases) runs on
the `node` first on the worker's `PATH`, which the old check did not constrain
either. A project that pins its Node gets that Node on both machines.

## Artifact compatibility

Two machines reuse each other's completed
React Native and SwiftPM artifacts when their builds report the same
`STIM_BUILD_COMPAT` (`packages/stim-cli/src/engine/toolchain.ts`, in the
`stim` package because `@stim-cli/core` is a ranged dependency). Bump it when a machine with the same value but
the other version of a file listed in `scripts/build-compat.json` would
build a different artifact or read a build or artifact message
differently; a fix that makes a failing worker build succeed, or a field
negotiated by a `hello` feature, needs no bump. `pnpm run lint` fails until
`node scripts/build-compat.mjs --update` records the change, and the
reviewer checks that record against this rule. The compatibility version
never enters the local cache key. Project parsing lives in the exact-pinned `xcode-project` package, which `scripts/build-compat.json` cannot list: bumping that pin needs the same review against this rule.

A client job can run on a different engine, but a retained artifact still needs proof that its producer would build and describe the same artifact. Keeping the version out of the local key preserves locally valid cache entries when a wire contract changes. [Wire versions](https://github.com/appandflow/stim/pull/5327).

## Worker dependency installs

A worker reuses its dependency install while the lockfile, the install
arguments and the pinned Node major match its install marker. Beside the
marker it records a digest of the `package.json` and `.patch` files under the
install folder, taken from the job's manifest, together with the modification
time of the marker it wrote; it removes the marker before any install and writes both only after the
install exits 0. When `node_modules` exists and that record is missing or no
longer matches, as after a failed install or one another Stim version ran, the
worker removes the record and `node_modules` in the install folder and next to
each of those `package.json` files, then installs. A `node_modules` folder or link
that the checkout syncs stays. An install over the tree is not enough:
Yarn classic's `install --frozen-lockfile` does not rerun an edited workspace
member's `postinstall`, and no install reverts a removed patch, so the worker
would compile against the old tree and store the result under the new key. One
record covers every app under the install folder, so switching apps does not
reinstall. It overcounts a `package.json` edit no install reads, which costs a
clean install, never a stale tree. Chosen by the coordinating session for
[#6779](https://github.com/appandflow/stim/issues/6779), not by the maintainer.

## Worker artifacts in the client cache

The client stores an app or APK a worker returned in its own build cache with
the worker's pinned server key beside it. Such an entry is a hit only while an
approved build-machine credential on the client pins that key, so `stim remote
remove`, `doctor --fix` forgetting the machine, and a re-pairing under a new
key all turn it into a miss, and the next store replaces it even without
`overwrite`. The check runs when the entry is read instead of deleting entries
at removal, because the cache root can be shared by Stim homes whose
credentials differ. An entry without the record, from a local build, a cache
provider or an earlier version, stays a hit.

When a client without CocoaPods accepts the fingerprint a worker reports after
its own `pod install` (a rekey), the client cannot recompute that fingerprint.
It stores the app under the rekeyed key with a suffix derived from the worker's
key and the canonical project path, which no lookup builds, so another project
or a local build that computes the same fingerprint never installs it. The same
workspace still reaches it through its recorded last build. Verifying the
fingerprint instead would need the worker's generated Pods tree on the client.
Issue [#6578](https://github.com/appandflow/stim/issues/6578).

## Repository ownership and cleanup

A hosted macOS session takes a build the same Mac ran for
it, instead of an upload, only when the build client and the device-host
client are approved for the same client key, and only bytes matching the
client's verified bundle manifest. The worker builds each client and
repository in its own area and Stim home under `server.workerRoot`, guarded by an ownership
claim. Non-Android claims follow the worker process group. Android claims
stay child-pending because Gradle daemons leave that group; cancellation
releases them only after this repository's verified daemon identities exit.
The worker attempts owned simulator cleanup before preparing the mirror. Mirror
preparation initializes Git, transfers files, and verifies the resolved project
path before running project tools. An ordinary preparation failure reports its
cause so the host can release the claims after verifying the worker's process
group has exited. Mirror Git commands use normal Git
repository discovery to preserve its ownership checks and require the resolved
root to be the mirror before changing the initialized config or index. They disable hooks
and automatic maintenance and ignore inherited templates, config, and
repository paths. A mirror with a `commondir` refuses before running Git.
An incomplete Git directory in an owned mirror can be initialized in place.
Native source indexing runs afterward and may
start Git clean filters configured in the mirror. A failure in that step
retains the claims because the worker cannot verify the filters' cleanup.
Unknown cleanup or a server crash retains unresolved repository and build-slot
claims for manual inspection and recovery, and the refusal names one command
that removes the fingerprint work directory and every retained claim. A worker
stopped with SIGTERM (a cancel, a closed connection or the build timeout)
aborts its fingerprint evaluation, stops its Gradle daemons or Exact simulator,
and reports a settled `cancelled` result only once every
process group it started outside its own through exec is gone; the host then
releases the claims after the worker's own group has exited, as for a finished
build. A worker that does not report within the kill grace period is killed and
keeps its claims. Off Windows, a stopped build's host also follows what the build
tool started in other process groups (Xcode runs its build service and each
script phase in a group of its own): before it first signals the worker's group,
and at each check after, it walks the process tree down from the group's members,
while the group is not yet seen empty, and from the processes it recorded whose
identity still matches, records each one outside the group by its identity once a
second listing confirms it, signals a recorded process only while that identity
still matches, and releases the claims only once the group and every recorded
process are gone. Once the group reads empty its id is no longer signalled or
walked from. A process listing or identity it cannot read, a captured process that
left the tree before it was confirmed, or anything still running a kill grace
period after SIGKILL ends the build `cleanup-unresolved` with its claims kept; the
outcome is recorded either way. A process whose parent exited before a walk saw
it is not seen: one that left the tree before the first walk, or one started
after a walk whose parent exits before the next. A daemon the build started that
would have outlived it is stopped too.
This SIGTERM rule and the tree walk were chosen by the implementers of #5792, not
by the maintainer. stim-server evicts areas of approved
clients unused for longer than `server.workerAreaMaxAgeDays` and, near the disk
floor, the least recently used not used in the last 3 hours, which under the
floor also go; it keeps each client's most recently used area and retains one
with a live build, unfetched output, a running Gradle daemon or a held or
unresolved claim. Under the area's claim it creates an empty record, whose name
alone carries the repository and id because a client's build can write there,
renames the area out of `repos/` and moves aside the short directories whose
`.owner` names the area, then deletes outside the claim, the record last, so a
later pass finishes a failed or interrupted deletion. Windows has no process
groups:
cancel stops the worker tree with `taskkill /T`; each checkout and repository's
Gradle home live in private `windowsShortDir`s under `<SystemDrive>\sw`,
because the NDK's ninja cannot open longer paths. The repository's daemon
follows Gradle's idle policy after an Android build. Each build clears only
the old generated idle-timeout override in its selected owned Gradle home.
Cancellation drains only that repository; whole-client revocation and low
memory retain their client-scoped cleanup. Low-memory sweeps wait until no
offloaded build is running. Gradle stops a daemon
whose Gradle home is deleted.

Cancelling a build used to stop another repository’s Gradle daemon when both shared a Gradle home. Repository-local identities and claims let the sibling build continue. The eviction record has a name-only identity because the build can write inside the directory being evicted. [Gradle cancellation](https://github.com/appandflow/stim/pull/4725), [Area eviction](https://github.com/appandflow/stim/pull/5207).

A client records, in each workspace's state (`buildAreas`), each worker it sends a build or test to,
the approval kind (missing means build), the area's name, the checkout's canonical root and its volume's device id,
before it syncs or fetches. Once that checkout is proven gone (`stim worktree remove` of a linked worktree, which `gc`
and maintenance also run, or the reclaim of a project whose folder is already gone), it asks each recorded worker, in
parallel and within 5 seconds, to drop each area with `build.area.drop`. The request names only the area and uses
the corresponding build or test approval. Both can name the same area.
Proven gone means the root is absent and its nearest existing ancestor is on the recorded device, so a
checkout on an unmounted volume, whose mount point then sits on its parent's volume, is never taken for removed; a
record without the device is not read. The client checks again just before it sends the request, and a connection
that opens after the deadline is closed unasked, since the area name hashes only the path and a checkout recreated
there would be the one dropped. The worker takes the client from the authenticated connection, so a client reaches
only its own areas. It accepts only a name that is exactly one of the client's area entries, never its claim set or
another spelling of it, and checks again after listing processes, so an area moved or a client removal started
meanwhile answers as such. It drops the area, its client's newest included, unless one of eviction's per-area retain
rules holds (a live build, unfetched output, a running Gradle daemon, a held or unresolved claim, a device its home
lists, or a process list it cannot read), with the same claim-guarded move aside, answers once the area is out of
`repos/`, and deletes it after. The planner's age, free-space and newest-area rules do not apply. It prunes the
client's unreferenced blobs only while another area of that client remains, so the next checkout of a
worktree-per-task client reuses them. Removal never waits longer or fails for it: a worker that is unreachable,
unpaired, refuses or answers late is skipped. Older workers can refuse the method or require build access for it.
Their `server.workerAreaMaxAgeDays` still applies. After a connection failure or timeout the process skips that
worker for 10 minutes for the affected approval only.

A worktree per task leaves one area per removed worktree on the worker, each 14 to 28 GB, for the full age limit.
A worker serving one agent machine held 670 GB of such areas at 94% disk while the least-recently-used floor never
triggered. The area name hashes the checkout's real path, which cannot be recomputed after the folder is gone, so
the client records it when it first uses a worker.

Recorded in [#6289](https://github.com/appandflow/stim/issues/6289):

Maintainer decision: "Yes, file it (Recommended)", 2026-11-24, choosing to file an issue "so a worker drops a client checkout's build area as soon as that worktree is removed (instead of waiting out the age limit)".

Maintainer decision: "can u file and implement too", 2026-11-24.

The method name, the record in workspace state, the 5-second deadline and 10-minute skip, dropping a client's
newest area, keeping its blobs when no area remains, and answering before the deletion finishes were chosen by the
implementer of #6289, not by the maintainer.

The first job requesting `sharedArea` gives the build and test approvals
for the authenticated public key a fresh worker-generated `workerId`.
Later approvals of that key inherit it. The job receives this folder id
for storage and claims, and its own approval id for audit, cancellation and
reattachment. Old clients run their own engine without post-test source verification,
so they keep using their separate approval folders. Once the key has a
shared folder, maintenance retires the old areas under the same retain
rules as checkout removal. The last revocation retires the shared folder.

A revocation removes a client's folder under `server.workerRoot` only when a job of that client ran in the stimd that
sees it, so the registry records each build client id it drops (a revocation, or the record a fresh setup of the same
key replaces) in `server/removed-build-clients.json`, in the same transaction and before it rewrites
`build-clients.json`. A record file that cannot be read whole is left as it is and records nothing. Each eviction pass,
while stimd is ready, removes the folder of a recorded id that the approvals, read whole, do not name, through the same
removal as a revocation with the same retain reasons, each logged once until it changes. It acts on nothing when either
file cannot be read whole or an approval entry's id is not a registry id, and an approval entry this version cannot
read, or whose `capabilities` is not a list of names, names its id. A folder with no record stays whatever it is named
or holds, because a client's build writes there. Every removal of a whole client folder, a revocation's included, stops
the client's jobs and drops its kept bundles, then keeps the folder while the approvals cannot be read whole or still
name the id. An id leaves the record only after this process deleted that folder, never because the folder reads absent,
which an unmounted volume also shows: the folder is checked again, by device and inode, just before it is deleted, and
one that went away or changed meanwhile stays recorded. Folders orphaned before this rule, or by hand-editing the
registry, have no record and are not removed automatically. Test records (LLP 0020) get the same record and removal:
the approvals are `build-clients.json` and `test-clients.json` together. One of the two that is missing names no
client while the other is there; both missing count as unreadable.

A worker held 7 areas, 20 GB, of a client that `stim pairings` no longer listed a month after a revocation no running
stimd had served, while age eviction, which reads only approved clients, never reached them. Recorded in
[#6294](https://github.com/appandflow/stim/issues/6294); the rule follows the issue's fix idea, written by an agent,
and the recorded-removal design, its file and format were chosen by the implementer of #6294, not by the maintainer.

## Service and engine updates

`stim service` installs,
reports and removes the worker's per-user service, a LaunchAgent on macOS,
a systemd user unit on Linux or a scheduled task on Windows, whose action is
Stim's supervisor because Task Scheduler does not restart an exited process,
and, only when asked, a tailnet-only serve
route; it never enables Funnel, never runs sudo or elevates, and never touches pairings,
`$STIM_HOME/server` or settings. With the Stim engine installed, a launchd
or systemd unit names the engine's `bin/stimd` shim and follows the engine. `stim engine update`
and `stim engine rollback` move it through the engine store's drain and switch,
and a crash-looping build is rolled back to `previous` by its own next boot. Linux workers take Android and Linux builds and can separately approve
`device-host` for Linux apps (LLP 0037).
Windows workers take Android and Windows builds and can separately approve
`device-host` for Windows apps (LLP 0036). A client approved for `build`,
`device-host` or `test` can update this machine's engine over an authenticated network connection
(`engine.update`, which runs this build's `engine-select` as an unattended
promotion), and no other connection can. An exact npm release needs no setting; a client's own
packages are taken only while `server.acceptClientBuilds` is `true`, its
default being `false`.

`stim remote update <machine>` picks the newest release on the worker's channel
whose peer is at least the client's, or, with `--to <version>`, exactly
that published release. Doctor and the `peer-too-old` refusal name
`--to` with the client's own version for a worker whose peer is too old:
the npm listing carries no peer per version, so a channel pick can land on a
release older than the worker, which refuses a downgrade, while the client's
own version, when published, always carries the client's peer; a client on an unpublished build gets a remedy naming a version npm does not list. An unpublished version, or
`--to` with `--channel`, refuses with `STIM_BAD_ARG` before the worker is
asked. The flag is `--to`, not `--version`, because `--version` anywhere
after a `remote` subcommand prints Stim's version. Maintainer decision: "yes do
it for 2.0", 2026-11-26 ([#6508](https://github.com/appandflow/stim/issues/6508));
the maintainer chose the name `--to` in the coordinating session on 2026-11-26,
which the issue does not record.

A service installed before the engine existed keeps running the build its unit names: neither the server nor stimd rewrites or reloads a unit at boot. `stim setup`, `stim service status` and `stim doctor` report a managed unit that does not run what `stim service install` writes now and print `stim service install` as the remedy, the only path onto the shim: a LaunchAgent whose plist `ProgramArguments` or `ProcessType`, or the arguments launchd loaded, differ (Maintainer decision for LaunchAgents: "do the small fix for 2.0", 2026-11-19, [#5859](https://github.com/appandflow/stim/issues/5859#issuecomment-7024979961)), and a systemd unit that names node while the engine store has the shim, or sets no `KillMode=process`. `stim setup` still reinstalls a unit whose script or options differ, as install does. Chosen by the lane for #6027, not by the maintainer: the boot rewrite this replaces could drop a key a user added to the plist and leave a staged file, and the stale finding already names the fix. A Windows task runs the build it was installed with, since the engine writes no Windows `stimd` entry (#5602).

An engine switch under a launchd or systemd unit hands over through the unit's job, so the stimd that serves the unit's port stays inside it and stopping or restarting the unit stops or restarts that stimd (#6003). The job ends up the owner of a home whose unit follows the engine: its job runs the engine's `bin/stimd` shim and, on Linux, systemd has loaded the unit with `KillMode=process`. A stimd the job runs (its `XPC_SERVICE_NAME` or `STIM_SERVICE_LABEL` names a unit install wrote for its port, and it has no `--unit-successor`), whose unit follows the engine, starts no successor at a switch once the shim names the new build, or at a crash-loop rollback; while the shim still names an older build it hands over to a successor as before. At a switch it logs `successor_job`, shuts down and exits, and KeepAlive or `Restart=always` runs the shim again, which starts the new build inside the job. launchd starts a job that ran longer than its 30 s `ThrottleInterval` again at once; systemd waits `RestartSec`, 30 s. Nothing reserves the home during that restart: a command, Stim Desktop or `stim ci` that needs a stimd then starts one, as on any home, and `stim share list` or `stop` reports saved live links as resuming when the service or the next command starts stimd, not that nothing is shared. A command of the new build that the outgoing job's stimd refused also starts one once that stimd is gone, because its refusal says the home goes to the job (`job: true`) and no successor will come, and `stim pair --port` asks that stimd for the net thread on the port it pairs for. When the job's process finds the home held, it asks the holder for the service's net thread naming its unit, as LLP 0012 describes, and a holder that is neither the job's stimd nor attached to a command records that the service takes the home back when it accepts the ask, or when it refuses it only because its own net thread serves other options that Stim Desktop did not ask for: it exits once no command runs, nothing is pinned, its net thread is not share-only, no offload is under way, from an accepted package upload through the job's exit, an artifact delivery included, no hosted device session is open and no workspace action such as a worktree warm runs in its net thread (the net thread reports how many of these are under way), and the job's process has run for launchd's 30 s `ThrottleInterval` since it started, which its ask carries (`startedAt`), so that launchd restarts it at once when it exits, starts no successor, and hands its device log streams over as at an engine switch, so the job's stimd resumes them under the same stream ids. The job's process serves through the holder until the holder closes the connection, then exits, and launchd or systemd starts it again, which takes the home. This costs the unit's restart delay: launchd starts a job that ran for its `ThrottleInterval` again at once, which is why the holder waits for it (a shorter run would leave the home empty for the rest of the interval, long enough for Stim Desktop's 10 s poll to start a stimd that the next job takes back again, in a loop), while systemd waits `RestartSec`, 30 s, during which a command that needs a stimd starts its own, which the job takes back the same way once it is idle. A job's process that the holder refused exits the same way. The maintainer chose this shape in the coordinating session for #6025 on 2026-11-20, picking "Service wins later" when asked whether commands should wait on the service manager or start stimd as today with the job taking the home back once that stimd is idle, and later in that session chose to exit and let the service manager restart the job rather than take the home back in place, and to drop the protections listed below as accepted risks; the issue does not record these choices. Remaining risks: until it is idle, a command's stimd serves the unit's port outside the job, so stopping or restarting the unit in that window leaves that stimd running; a holder whose net thread Stim Desktop started on other options refuses the service's ask and is not replaced, the open decision of #5095, but its successor after an engine switch is replaced, as is a stimd Stim Desktop started that has no net thread yet, each costing Desktop one reconnect; a `stim serve` the user runs in the foreground, or one that serves through an existing stimd, is taken back like a command's stimd, which ends it; a command that a stimd of an earlier 2.0 prerelease refused waits the usual 15 s for a successor once; and a build older than this rule never asks to be replaced. A unit install writes on Linux sets `KillMode=process`, as the transient successor did, so the stimd's exit at a switch does not kill the Metro servers, tunnels and adb server it leaves for the next stimd to adopt; a unit written before this keeps systemd's default, which would kill them and the emulators hosted sessions booted, so a stimd whose unit systemd has not loaded with `KillMode=process` keeps the successor handover until `stim service install` runs again. A stimd reads the mode systemd has loaded (`systemctl --user show -p KillMode --value`), not the unit file, so a drop-in that sets another mode, or a file systemd has not reloaded, also keeps the successor handover. Stim does not add the line to an existing unit; `stim service status`, `stim doctor` (`server-service-stale`) and `stim setup` name the install, with the unit's own options, for a unit install wrote whose file sets no `KillMode=process` (#5873). Maintainer decision: "I agree lets do this and ur recommendations from prev messages, also lets do the changes now that u flagged as after 2.0 id rather delay than ship what we have", 2026-11-20 ([#6025](https://github.com/appandflow/stim/issues/6025)), which takes the recommendation to read the loaded mode and print the reinstall remedy, with no boot-time migration. The same setting leaves those children running when the unit is stopped, restarted or uninstalled, as a LaunchAgent does with the detached children of its stimd. On Linux a switch now leaves the port unserved for systemd's 30 s and the boot, where a transient successor bound within 10 s; connected phones, Desktop and offload clients reconnect after it. A unit that keeps the successor handover, by its first switch onto this build or a Linux unit without `KillMode=process`, still has its main process as a waiter after the switch, so stopping or restarting the unit does not stop the stimd that serves its port. A stimd that a command started before the unit's process, or that an earlier build started outside the job with `--unit-successor <label>`, leaves the home the same way once it is idle: the job's process names the label in its `net.ensure` ask only when its job runs the shim. A stimd that no shim unit's job runs keeps the handover to a successor it starts: `stim serve`, including a shim-less unit's `stim serve --service`, and the stimd of Stim Desktop or of a command. Chosen by the implementing lane for #6003, not by the maintainer.

The unit's process waits the same way whenever its home is already held when it starts, by a stimd that Desktop or a command started first. `stim service status` names the process that listens on the unit's port, whether it is the live stimd of the unit's Stim home (by that home's stimd claim and its process identity), and whether the job runs it (the job's process, or its direct child: Stim Host spawns the shim, which execs node); `--json` adds this as `listener`. Before stopping a job that runs a process, `stim service install` looks for the successor that serves the unit's port from outside the job, and counts a stimd only when all of these hold: the unit's home's live exclusive stimd claim names it with the same process identity; the claim's `serviceUnit` names the label being installed. A stimd records a unit label there only with positive provenance: it runs `__stimd --service` without `--carried` (or the shim-less unit's `stim serve --service`) and the job's environment names a unit that `stim service install` wrote for its port (launchd sets `XPC_SERVICE_NAME` to the job's label, and a unit install wrote sets `STIM_SERVICE_LABEL`), and it records that label; or it was started with `--unit-successor <label>`, which a stimd holding a label passes to the successor it hands the home to. The mark guards against stopping a stimd by accident, not against a same-user process that forges it with these arguments or variables, which could signal stimd directly anyway, so it is not checked against the service manager. A plain `stim serve`, a stimd that Desktop or a command started, and a successor an older build started with `--service` alone carry no mark. The stimd must also not be attached to a command or be this process, must listen on the unit's port, and must not be the job's process, with a readable parent that is not the job's process, so it is not the job's direct child. After the job stops, install reads the claim, its identity and the listener again; when `run/stimd.json` still names that stimd it sends one SIGTERM, the signal stopping the job sends to a stimd inside it, and when the record is gone the stimd is already shutting down, so it is not signalled again, since a second signal forces its exit and records an abnormal boot. Either way install waits for it to exit within the same 45 s. Nothing is signalled on Windows, where Stim writes no engine shim, when no job is loaded, or when the job runs no process (launchd between restarts, systemd `activating (auto-restart)`). When the stimd outside the job passes every check but its claim names no unit or another label, because Stim Desktop, `stim serve`, an older build or another unit started it, install refuses before unloading the job and before its rollback path, leaves the service as it was, and names the home, the pid, `kill <pid>` and running the same `stim service install` command again, not a different command, since an install with only `--label` takes the default port and options. Stopping that stimd also stops what Desktop or that command is using. Any other listener install cannot attribute this way is left running, and install waits out the port and fails as before. `stim service uninstall` signals nothing: it keeps #5756's refusal while the home's verified stimd still listens. The stopped successor is the stimd Desktop and commands of that home share, as when it runs inside the job. Chosen by the implementing lane and the coordinating session for #5858, not by the maintainer. On Windows no stimd is marked.

A per-user service keeps worker ownership with the approving user. A version-neutral launchd or systemd shim lets the engine switch after work drains without replacing service setup or pairings. [Engine integration](https://github.com/appandflow/stim/pull/5380).

Mutating hosted work outside a reserved session, such as a runtime install,
uses its existing tracked worker as the busy fact until that worker settles.
The server's existing busy notification and `hostedWork` health fact include
it. Read-only offer and report probes do not hold succession, and the existing
owned-session takeback hold is unchanged. This closes the missing runtime
worker case from #6049 without a separate counter for each action. A bounded
runtime RPC failure does not clear busy while its worker group is unverified;
the existing group watcher proves later settlement and then clears the fact.
The pre-existing cross-thread window before stimd observes a busy notification
remains: admission racing an already committed takeback can still be cancelled.

## Machine names are labels

A person can name a `remote.machines` entry. `stim remote update <machine>
--name <name>` stores the name in the machine setting `remote.machineNames`,
keyed by the exact entry, under the config lock; an empty name removes it.
`stim remote list`, doctor's `remoteMachines` and `deviceHosts`, and through
`machine.details` the phone app, carry it as `name`. Stim Desktop shows it in
place of the name the machine reports and writes the setting through
`desktop.settings.write`, after reading the settings again so a name set
elsewhere since its last read is kept. The setting validates every name, so a write from Desktop or
`stim settings set` cannot store a blank, padded, over-64-character or control
character name. Under the config lock, writing `remote.machines` drops the
names of entries it no longer has, and writing `remote.machineNames` keeps only
the keys `remote.machines` lists, so neither `stim settings set` nor a full map
Desktop wrote after a concurrent `stim remote remove` can store a name for an
entry that is not there.

The name never selects a machine. `--remote`, `--remote-build`, the placement
settings, credentials and approvals keep using the entry, so a rename cannot
change where work goes or which key is trusted. `remote.machines` stays a list
of strings because every reader, including older engines that share the
config, parses it as one.

Maintainer decision: "Also can we have option to rename machines", 2026-12-16, quoted on [#7372](https://github.com/appandflow/stim/issues/7372).
Maintainer decision: "Shared Stim name (Recommended)", 2026-12-16, quoted on [#7372](https://github.com/appandflow/stim/issues/7372), described as: stored with the machine entry in this Mac's Stim config, so Desktop, the phone app and stim remote list all show it; adds a rename field in Desktop and a stim remote update --name flag. Chosen over a Desktop-only label.

Chosen by the implementing agent, not the maintainer: the separate
`remote.machineNames` setting, the 64-character limit, the name not acting as
a selector, and `--name` refusing `--to` and `--channel`.
[#7372](https://github.com/appandflow/stim/issues/7372).

## Code

- [Worker approval](../packages/server/src/setup.ts), [job launch](../packages/server/src/offload-jobs.ts), and [engine update authorization](../packages/server/src/handlers/engine.ts).
- [Worker entry trust in the client cache](../packages/stim-cli/src/cache/build-cache.ts).
- [Build placement](../packages/stim-cli/src/offload/client.ts) and [compatibility version](../packages/stim-cli/src/engine/toolchain.ts).
- [Offload job host](../packages/stim-cli/src/job/offload/host.ts) and [worker service](../packages/server/src/service.ts).
- [Area drops a removal requests](../packages/stim-cli/src/offload/build-areas.ts) and [the worker root that serves them](../packages/server/src/build.ts).
