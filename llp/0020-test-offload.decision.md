# LLP 0020: Test offload

**Type:** Decision
**Status:** Active
**Systems:** Server, Transport, Builds, Tests
**Author:** Janic Duplessis / Claude
**Date:** 2026-11-12
**Related:** LLP 0008, LLP 0009

## Test approval

stim-server records a separate `test` approval for a requesting machine. It
never comes with `read`, `control`, `build` or `device-host`, and none of
those grants it. The operator runs `stim setup --test` (or `stim-server setup
--test`) with the requesting machine's setup ticket in
`STIM_SETUP_TICKET`, which approves at most one request per capability, from
the key that holds one ticket, until one expiry. The terminal question is its
own Y/n (Enter approves), and it says that the machine may run any command it
sends, as this user, with no sandbox; `--yes` approves without a terminal. An
SSH-driven run is not offered, and setup never enables Funnel or changes TCC
for it. Approval is terminal-only: Stim Desktop's in-app approval
(`desktop.setup.subscribe`) refuses a request that includes `test` and points
to the terminal command, until Desktop shows the test wording. Stim Desktop
lists a test record as a test client with the warning tone of a build client,
never as a phone, and offers it no View or Control. `stim pairings grant` and `devices grant` never grant it; they name
setup and `stim pairings revoke`. Test clients live in
`server/test-clients.json`, apart from `devices.json`, `build-clients.json`
and `device-host-clients.json`, and a `hello` with `access: 'test'` acts only
as that record. A connection through stimd's local socket never gets it.
`stim pairings` lists the record as kind `test-client` with access `test`, and
revoking it closes the client's connections.

A Linux or Windows worker may approve `test`.

Maintainer decision: "U can boot a tiny windows vm on appadnflow aws that u have creds for and install stim there to test, if u hit any problems fix it in stim!", 2026-12-12 ([#7307](https://github.com/appandflow/stim/issues/7307)).

A worker's `/health` carries `busy.tests`, which a server that takes `test`
approvals always reports. Setup asked for `--test` refuses to reuse a running
server whose `/health` lacks it, because that server would never turn the
ticket into a record, and names the update instead.

The proposed test command would have given the approved machine a remote
shell. The build recipe fixes which project steps can run. Separate records
let a worker grant and revoke the two capabilities independently.

Maintainer decision: "Separate test capability", 2026-11-12, in answer to which
permission a worker should require
([#5529](https://github.com/appandflow/stim/issues/5529#issuecomment-6834426069)).

A test-approved client may also ask the worker to update its engine
(`engine.update`), as build and device-host clients can: to a newer exact npm
release, never a downgrade, or to the client's own packed packages only while
`server.acceptClientBuilds` is `true`. That, the Linux
approval and Windows refusal, `busy.tests` with the setup refusal, the
refusal over the local socket, and terminal-only approval are coordinator proposals from the plan on
#5529, not quoted decisions.

## Test slots and the local test command

The test slot class, `concurrency.maxTests`, and the test wait queue shipped
in #5573. Worker-side test approval shipped in #5576 and follows the rules
above.

`stim test` runs a test command on this machine under one of those slots, and
sizes the test runner's workers to the machine. Each agent's test run used to
start one worker per core, so runs from parallel worktrees overloaded the
machine and failed from CPU starvation, and nothing admitted them the way
native builds and boots are admitted.

Maintainer decision: "Can we implement a test command that would try to run tests in most optimal way? Maybe pass flags to jest to handle parallelism and avoid overloading the machine? Also support for offloading tests to othrr machine", 2026-11-18
([#5940](https://github.com/appandflow/stim/issues/5940)). The offload half is
[#5941](https://github.com/appandflow/stim/issues/5941).

This reverses the 2.0 backlog triage, which retired the earlier proposal for a
`stim test` command with automatic placement. The original proposal and the
2026-11-12 answers remain in
[#5529](https://github.com/appandflow/stim/issues/5529); the command keeps the
name decided there, "Test".

- The command takes a test slot before it starts the runner, so runs past
  `concurrency.maxTests` wait in arrival order instead of competing for cores.
- It passes a worker count, `floor((cores - 1) / concurrency.maxTests)` scaled
  down by `cores / load1` past the core count, as a `--maxWorkers` flag, and
  only to a Jest or Vitest run Stim can see whole: one run directly, or a test
  script that is a plain `jest` or `vitest` command. Jest has no environment
  variable for it. Vitest's variables are not used: `VITEST_MAX_WORKERS`
  overrides `fileParallelism: false`, while the flag is applied before it, so
  a serial suite stays serial. A count the command or a visible config sets is
  kept, and any other command runs unchanged under the slot.
- The command runs in its own process group on POSIX, so a signal reaches the runner
  under a package manager, and the slot is released only once that group is
  empty: a launcher can exit while its workers still run, and a queued run
  must not start beside them. A run nested in another stays in the outer
  group for the same reason. On Windows, both local `stim test` and the offload
  test worker run inside a kill-on-close Windows Job Object without breakaway
  (`windows-report.ps1`) that terminates and waits for every descendant in the
  job via `QueryInformationJobObject` before confirming settlement and
  releasing the test slot and repository claim.

## A fixed worker count

The machine setting `concurrency.testWorkers` (environment
`STIM_TEST_WORKERS`) fixes the worker count every `stim test` run passes. At
`0`, the default, the count comes from the formula above. Above `0`, each run
passes exactly that count, wherever it would pass a derived one: the same
Jest, Vitest, `node --test` and Cargo rules decide whether a run gets a count at all,
and the setting changes only the number. The stderr line and the
`test_workers` debug log name the setting as the source.

The formula leaves no way to pick the slot count and the worker count
together. A shared 8-core agent host that wants 4 test slots at 2 workers
each gets `floor(7 / 4) = 1` worker per run from it.

The load-based reduction does not apply to a fixed count. That host runs at a
load near its core count by design, so the reduction would cut the count back
to 1 in exactly the case the setting exists for. The operator who sets both
values has already chosen the total for the runs Stim sizes: at most
`concurrency.maxTests x concurrency.testWorkers` workers, which the test slots
enforce for every run that is not nested in another `stim test` run.

Maintainer decision: "Can worker count be configured", 2026-11-24
([#6223](https://github.com/appandflow/stim/issues/6223)).

Maintainer decision: "add the setting", 2026-11-24
([#6223](https://github.com/appandflow/stim/issues/6223)).

The name, the `0` default, the environment variable and skipping the load
reduction are proposals in the pull request, not quoted decisions.

## The plain form reads the test script

Without a command, `stim test` runs the project's `test` script through the
package manager whose lockfile is nearest, and reads that script only to tell
whether it is a plain `jest` or `vitest` command that can take the flag. Stim
never rewrites or replaces the script. This is an exception to the rule that
Stim does not infer commands from project scripts
([LLP 0014](./0014-native-builds.decision.md#use-fixed-invocations)): the user
asked for the project's own tests, and the script is how the project names them.

Maintainer decision: "Sounds ok for plain form", 2026-11-18, in answer to
whether to keep the plain form or always require `stim test -- <command>`
([#5944](https://github.com/appandflow/stim/pull/5944#issuecomment-6996607122)).

The script and config checks, `--wait`, `--no-wait`, the `STIM_TEST_RUN`
marker with its nested run that takes no slot, the worker formula,
`capacity.tests`, opt-in `SIGHUP` routing and the Windows refusal are proposals
in the pull request, not quoted decisions.

## Test kinds

`stim test` groups a project's tests by kind: `js`, `rust`, `android`,
`macos`, `web`, `ios`, `android-device`, `e2e-ios` and `e2e-android`, with
`e2e` standing for the `e2e-*` kinds. `stim test <kind>` runs the named kinds,
and plain `stim test` runs every kind the project has, in that order. A word
before `--` must be a kind, so an arbitrary command always goes after `--`.
When the `test` script already names another kind's runner (`cargo`,
`gradlew`, `playwright`, `cypress`, `xcodebuild`, `detox`, `maestro`), plain
`stim test` skips that kind, so it does not run twice.

Maintainer decision: "Can do all the kinds yea, lets do stim test js, stim test no args default to all kinds project has", 2026-11-18
([#5951](https://github.com/appandflow/stim/issues/5951)).

Maintainer decision: "For test go with all ur recs", 2026-11-18, accepting
the recommendations D1 to D10 of the plan on
[#5951](https://github.com/appandflow/stim/issues/5951#issuecomment-6996808445),
among them that a bare operand must be a kind and that a kind the test script
already runs is skipped.

Stim runs `js` when the nearest `package.json` has a `test` script and `rust`
when it finds a `Cargo.toml` in the current directory or an ancestor. The
Rust kind runs `cargo nextest run` when `.config/nextest.toml` exists alongside
that manifest or an ancestor `Cargo.toml` and `cargo-nextest` is on `PATH`,
else `cargo test`, from the nearest manifest's directory. Plain `stim test` runs JS then Rust under one test slot per kind, skipping Rust
when the JS script already names Cargo or when a local run has no `cargo` on
`PATH` while another kind can run. On a Rust-only project or when kinds are
named explicitly, missing local `cargo` is refused with `STIM_BAD_ARG`. Naming
kinds bypasses the duplicate check and runs them in the given order. A multi-kind run
continues after a failure, reports each result, and returns the first failure's
status. Unimplemented kinds are refused with `STIM_BAD_ARG`. `stim test <kind>
-- <args>` passes arguments to one kind, and `stim test --list [--json]` lists
detected kinds without running them.

Stim runs `macos` when the nearest `Package.swift`, from the current directory
up to the git root, declares a `.testTarget(`. It never searches below the
current directory, so from a repository root a nested package's tests stay
unlisted, as `stim macos` needs the package directory too. The kind runs
`swift build --build-tests` under a build slot, releases it, and only then
takes a test slot for `swift test`, so a run never holds one slot while it
waits for the other. The build gets `--jobs` from the slot formula;
the tests get `--parallel --num-workers` only when no file under the package's
`Tests` directory imports Swift Testing, which runs in parallel on its own, and
the command sets no XCTest parallelism. Arguments after `--` go to
`swift test`. The test step is plain `swift test`, not the plan's
`swift test --skip-build`, because the plan 1.2 command is a proposal, not one
of D1 to D10, and `--skip-build` ignores build flags such as `-Xswiftc`,
`--traits` or `--disable-testable-imports`: a run with them would pass on code
that fails `swift test` with the same flags. After `swift build --build-tests`,
the build inside `swift test` is a no-op (about a second for a package with
800 tests), and a flag that changes the build recompiles under the test
slot. `test.macos.command` (workspace and committed scopes, item 5 of
the decision above) replaces both steps with one argv run from the package
directory under a test slot; Stim adds the same flags to a `swift test`
override unless it already sets them, and runs any other program unchanged.
The kind stays on this machine; `remote-only` and a machine name refuse it.

Node gets `--test-concurrency` where Stim sees the whole `node --test` command.
Direct `cargo test` gets `CARGO_BUILD_JOBS` and `RUST_TEST_THREADS` from the
same slot formula without altering its arguments, so custom test harnesses
(`harness = false`) are never broken by libtest flags. `cargo nextest run` gets
`CARGO_BUILD_JOBS` and `--test-threads` before `--`. Explicit job or thread
flags, environment settings, visible Cargo configs that set `build.jobs`, and
nextest configs that set `test-threads` leave the Rust command unchanged.
Worker placement resolves the detected Rust runner on the execution host and
uses that host's environment, as it does for JS, except when extra arguments
are passed after `--`, in which case the worker preserves the runner selected
by the client so runner-specific flags (such as `--doc`) stay compatible.

Direct Cargo and nextest runs use the execution host's `sccache` from
`PATH`, if available. Explicit Cargo wrapper settings, including an empty
`RUSTC_WRAPPER`, take precedence. This also applies to the Exact plugin's
Rust builds ([LLP 0023](./0023-public-api.decision.md#exact-is-a-plugin)).
The shared cache and daemon are separate from each workspace's Cargo target
and test process group ([LLP 0005](./0005-cargo-target.decision.md#the-shared-rust-compiler-cache)).

## Test runs on a worker

`stim test --remote <local|auto|remote|remote-only|machine>`, or the
`test.remote` setting below it, decides where a run goes; the default is
`auto`. A refusal names whichever of the two chose the placement, and both
refuse `eas` and `proxy`. With `auto` a run stays on this
machine unless the machine is loaded (every `concurrency.maxTests` slot is
taken, or its 5-minute load per core is at or above `server.maxLoadPerCore`) or
the detected kind is unavailable on this host (such as `rust` without `cargo` on
`PATH`). An unloaded `auto` run whose kind is locally available makes no network
call. A loaded or locally unavailable `auto` run, and every `remote` run, asks
the machines in `remote.machines` order whose credential pins the machine's
server key. It prefers a worker busy with this checkout, then one that
already has it, with the configured order breaking ties. A build
or device-host credential pins the key; a worker that approved only `test`
refuses the build hello after the ticket handshake, so that check then sends
a `test` hello with the key the handshake proved and, once it grants `test`
and a person confirms the fingerprint on the local network, pins it in the
pending build credential. When none
does, the run comes back here with a stderr line naming why. `remote-only` and
a machine name never run here and refuse with `STIM_OFFLOAD_REFUSED` instead.
A run nested in another `stim test` run, or in a workspace that runs
services, stays here, since the outer slot and the service env exist only on
this machine; `remote-only` and a machine name refuse it.

The worker serves the run as the `offload-test` job kind, which needs its
`test` approval: a build approval alone is refused, and a test record cannot
start an `offload-build` or `offload-probe` job. stimd stops a running job
only when its client loses the approval of that job's kind. The job answers
`build.sync` and `test.offer`, `test.start` and `test.cancel`. It syncs the
checkout the way a build does, tracked and untracked files without gitignored
ones, into the same area as builds from that key in
`server.workerRoot`. Signing files go too: in review of
[#6960](https://github.com/appandflow/stim/pull/6960) the maintainer asked
for no signing filter on syncs to paired machines, which are trusted. A Bun project stays here, since the
worker's install reads only npm, pnpm and Yarn lockfiles. It takes one of the worker's own test slots and
the area's exclusive claim, installs dependencies with the build's
frozen-lockfile install, sizes the runner to the worker the way a local run
is sized, and runs the whole command in the worker's process group. Its
stdout and stderr stream back as `test.output` events and its exit status as
`test.exit`, which the job sends only after the output closed. The claims are
released only once that group is empty. `busy.tests` in `/health` counts these
runs. Before sync the client records the test area in the workspace's
`buildAreas`. When the checkout is removed, a `test` connection asks the
worker to drop the checkout's area under the [same retain rules as builds](./0009-build-offload.decision.md#repository-ownership-and-cleanup).
Older clients left no record. Their areas still age out. The folder survives
replacement or revocation while another build or test approval names it. A
worker that never approved builds has no `build-clients.json`; a registry
that is missing counts as naming no client when the other one is there.

Recorded in [#7602](https://github.com/appandflow/stim/issues/7602):

Maintainer decision: "could we keep 1 per workspace?", confirmed with "Ok", 2026-12-23.

Maintainer decision: "Lets try to have concurrent runs usr the same build worker and just wait. Sincr it has everything setup it is prob fasyer than getting another worker, and usually an agent will only do 1 thing at once", 2026-12-23.

The coordinator read #7602 as superseding the separate-folder part of
#5529 and applying worker preference only after the local-first decision.
An unloaded machine still makes no network request for an available kind in
`auto`. A remote run joins the [same checkout queue as builds](./0009-build-offload.decision.md#placement-and-fallback),
including on a named worker. Ctrl-C while waiting closes the connection.
The run takes no test slot and writes no test history until admitted.

A run that cannot come back here (`remote-only` or a machine name) also waits
when every slot there is busy or its load is at the limit, as a local run waits
for a slot here. The offer marks such a decline with `waits`, and `area.wait`
with `slot` waits for the slot too, also when the last one filled during the
sync. The worker's job takes its ticket in the worker's own `test-waits` queue,
so runs from every client and the worker's own runs take turns in arrival
order. A remote run arrives when its sync ends. While the worker's load or
`server.maxOffloadedBuilds` keeps a remote run out, it keeps its place among the
remote runs but holds back none of the worker's own. `remote-only` takes a machine
with a free slot before it waits for a busy one, and then waits for the first
busy one in order. `--wait` and `--no-wait` bound the wait, which ends with
`STIM_AT_CAPACITY`, by default after 90 minutes. A low disk or a missing tool
still refuses at once, also on a busy checkout. `auto` and `remote` do not wait
for a slot elsewhere: when none is free, or an older run is due the free one,
they come back here and wait here.

The limit counts from the first wait, so a slow sync does not use it up, and an
answer that arrives after it starts nothing.

Maintainer decision: "Stim should wait automatically if no build slots are
available" ([#7589](https://github.com/appandflow/stim/issues/7589)). The
queue, the 90 minutes and the choice among busy machines were chosen by the pull
request for #7589, not the maintainer.

The next sync verifies the files the test could have changed. A build can
reuse the install and ignored output, including Pods and Cargo targets,
subject to the [build checks](./0009-build-offload.decision.md#placement-and-fallback).

A run the worker refused before the command started falls back here as
above; once the command started, the client never runs it again here. A lost
connection reports and exits 1, and the worker stops the run at once, since a
test client never reattaches. Ctrl-C sends `test.cancel` and waits for the
exit, so the worker's slot and claim settle first. Every remote run prints
that gitignored files, such as build output and `.env`, stay on this machine,
and names `--remote local`; Stim cannot tell whether a suite reads them.

Maintainer decision: "Auto when loaded (Recommended)", 2026-11-12, in answer
to where `stim test` should run by default
([#5529](https://github.com/appandflow/stim/issues/5529#issuecomment-6834426069)).

Maintainer decision: "Use ur recs for test", 2026-11-12, accepting the
coordinator's recommendations of the flag name `--remote-test`, separate
worker folders for tests and no environment forwarding
([#5529](https://github.com/appandflow/stim/issues/5529#issuecomment-6834426069)).
In review of [#6960](https://github.com/appandflow/stim/pull/6960) the
maintainer asked for the flag to be `--remote`, spelled like the other
commands' placement flag and setting, so it is `--remote` and `test.remote`.

Maintainer decision: "setting name is ok", 2026-12-06, confirming the
`test.remote` setting key in review of
[#6960](https://github.com/appandflow/stim/pull/6960).

[#5941](https://github.com/appandflow/stim/issues/5941) scopes the first
version to one whole command on one worker, with output streamed back and the
exit status returned; sharding and result caching come later. The meaning of
loaded, the candidate list, the fallback rules, the nested and services rules
and the reuse of the build job timeout are proposals in the pull request, not
quoted decisions.

## Per-workspace test run history

Each `stim test` run records its active and recent state under `tests` in the
workspace's `state.json`, newest first, and `stim status --json` exposes the
public view as `tests` on the workspace entry (omitted when empty), capped at
`TEST_HISTORY_LIMIT` (10) with live `running` entries prioritized ahead of
completed runs.

- `stim test` resolves the canonical workspace root within the current Git
  checkout boundary when inside one (nearest registered project inside that
  checkout, Stim workspace/app root, Cargo workspace/manifest root, or the Git
  checkout root itself), so nested linked worktrees never resolve to their
  parent main checkout. Registration in `$STIM_HOME/config.json` and writing
  the `running` record are deferred until the run actually starts: locally
  after availability checks and slot acquisition succeed, and remotely once
  `test.start` succeeds and test execution begins on the worker (never at
  `test.offer`). `--list`, `--help`, and pre-start refusals (including declined
  offers, sync failures, `test.start` refusals, and pre-start worker setup
  failures such as `deps-failed` without fallback) neither register the
  workspace nor write a test run record.
- On start, the run writes a `running` record atomically under the workspace
  state lock with the CLI process's captured `{ pid, processToken }` identity
  on disk. Before pruning on write, provably dead `running` owners are
  downgraded to `cancelled` (clearing `owner`, `finishedAt: null`,
  `durationMs: null`) so crashed runs never outrank newer completed results; on
  disk, all genuinely active `running` records are preserved alongside up to
  `TEST_HISTORY_LIMIT` completed records so concurrent live runs are never
  evicted.
- Persisted `command` labels are safe fixed summaries (`cargo test`,
  `cargo nextest run`, `<manager> test`, `vitest`, `jest`, `node --test`, or
  only the sanitized executable basename for custom commands) so arbitrary CLI
  argument values and inline secrets are never written to state, and all
  persisted display fields (`command`, `runner`, `kind`, `machine`,
  `errorTail`) strip ANSI/OSC escape sequences and control characters.
- On completion, cancellation, or failure, the run clears its on-disk `owner`
  and writes `status` (`passed`, `failed`, or `cancelled`), `finishedAt`,
  `durationMs`, and `exitCode`. Failed remote runs also keep a bounded
  sanitized `errorTail` (at most 12 non-empty lines and 2048 bytes) from
  streamed `test.output`; local runs keep stdio inherited so interactive TTY
  output is unchanged.
- `status` strips `owner` from every reported entry and checks each `running`
  entry's `owner` with `inspectProcessIdentity` (or PID liveness when no token
  was captured), reporting a provably gone process as `cancelled` with null
  `finishedAt` and `durationMs`.

Maintainer decision: "Lets do both!", 2026-12-09, approving both machine-capacity
test slot visibility and per-workspace test run history in Stim Desktop and Stim
Mobile ([#7274](https://github.com/appandflow/stim/issues/7274)).

On Stim Desktop, per-workspace test runs render once on the main workspace
detail canvas (centered when there are no devices, and stacked below the device
tiles when devices are present) rather than duplicating in the right-hand
inspector.

Maintainer decision: "Can stim apps display test runs on the detail page, maybe where devices are usually", 2026-12-10 ([#7299](https://github.com/appandflow/stim/issues/7299)).

## What the first version leaves out

These gaps are deliberate in the first version; each call site points here.

- Gitignored files, build output among them, never reach the worker. Stim
  cannot tell whether a suite reads them, so every remote run says so and
  names `--remote local`.
- The job sends output without waiting for the client to read it, so a suite
  that prints faster than the network carries it is buffered in memory on the
  worker.
- Machines are asked one at a time, so an unreachable machine costs its
  connect timeout before the next is asked.
- `remote.buildPoolDisabled` does not apply to test runs.
- A test run takes no claim on the engine build its worker runs from, as a
  build does, so an engine cleanup during a run can break it.
- A worker that refuses `test.start` after it took the offer, for example
  because its last slot filled during the sync of an `auto` run, sends the run
  back here instead of to the next machine.
- `stim remote list` reports no test approval: a worker that approved only
  `test` still lists build and device-host as pending. A `stim remote add` or
  doctor fix after the setup ticket lapsed makes a new ticket and forgets that
  worker's key until it approves the new one.
- The `macos` kind never runs on a worker: a worker would need the build
  phase and its build slot as well as the test run.
- No client command asks a machine that is already paired for test access;
  the worker adds `--test` to the `stim setup` command it runs for the
  pairing.

## Code

- [The test command](../packages/stim-cli/src/commands/test.ts), [its kinds](../packages/stim-cli/src/engine/test-kinds.ts), [its runner plan](../packages/stim-cli/src/engine/test-run.ts) and [its workspace history](../packages/stim-cli/src/engine/test-history.ts).
- [The remote run](../packages/stim-cli/src/offload/test-client.ts) and [the worker's job](../packages/stim-cli/src/job/offload/test-host.ts).
- [Test records](../packages/server/src/registry.ts), [approval](../packages/server/src/setup.ts), [hello](../packages/server/src/handlers/hello.ts) and [listing](../packages/server/src/cli.ts).
