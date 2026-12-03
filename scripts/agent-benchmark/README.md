# Agent benchmark driver

This is the executable coordinator used by the published agent benchmarks. It
keeps machine-local pins, credentials, build artifacts, raw transcripts, and
device identifiers outside the repository while keeping fixture preparation,
dispatch, evidence collection, audit, cleanup, and reporting reviewable.

The driver runs the Expo iOS and Android readiness suites plus the JavaScript
launch-failure suite described in [`../../docs/agent-benchmark.md`](../../docs/agent-benchmark.md).
Runs are sequential. Never dispatch two cells against the same benchmark root.
Standalone native iOS, Android and macOS use the separate [native cohort](./NATIVE.md).
Freeze a copy of the coordinator before timed dispatch: proof receipts bind its
exact bytes, so editing a helper during a run invalidates that attempt.

## Matrix, arms and models

`matrix.mjs` defines the platforms, the three scenarios (app launch, native
change, error fix), the arms and the campaign model list; its data lives in
`website/src/data/benchmark-matrix.json`, which the website also renders. React
Native rows (Expo and bare) have all three scenarios; standalone native, macOS
and Exact have app launch and error fix. A platform or arm names the `pins.env`
keys it needs; `dispatch` passes the pins to `assertRunnableCell`, so a cell
refuses with the missing piece until its pin is set. `pins.env` may set `MODELS`
to a comma-separated list; the default is `claude-sonnet-5-5`. `FIXTURE_KIND=bare`
selects the bare React Native fixture (commit pin `BARE_FIXTURE_COMMIT`); the
default is Trailhead. Everything is local; there is no remote variant.

The `readiness` driver (`driver.mjs`) runs variants `javascript` (app launch),
`native` (native change) and `launch-crash` (error fix) on Expo and bare React
Native fixtures. `native-driver.mjs` runs standalone native, macOS and Exact
with variants `standalone` and `launch-crash`. Specifications of the fixtures
that do not exist yet are in [`docs/benchmark-fixtures.md`](../../docs/benchmark-fixtures.md).

### Expo agent CLI arm

Pins: `EXPO_AGENT_CLI_VERSION` (exact release), `EXPO_AGENT_CLI_INTEGRITY` (the
npm `sha512-` value) and `EXPO_SKILLS_SHA256` (digest of the directory
`STIM_BENCH_EXPO_SKILLS` points at, which holds the Expo skills the tool
installs). `driver.mjs prepare-expo-agent-cli` installs the pinned release with
`npm install --prefix $STIM_BENCH_ROOT/expo-agent-cli` and writes an
`expo-agent-cli` shim; it is separate from `runtime/` so the arm cannot read the
Stim package. Dispatch re-checks the version, integrity, skills digest and that
the fixture's `package.json` does not set `buildBackend` or `deviceBackend` to
`eas`, puts the shim on the arm's `PATH`, sets `EXPO_NO_TELEMETRY=1` and removes
`EXPO_TOKEN`. Collection rejects the cloud usage named in the package README
(`--eas`, `deploy`, `feedback`, `login`, `logout`, `register`, `eas` or `eas-cli`
invocations, `EXPO_TOKEN`, `@latest`) from the recorded commands. The timed
shell must resolve the pinned Expo CLI and have no Stim executable on PATH.
The arm creates the assigned simulator or emulator and passes its device ID
to the Expo CLI. Android uses the supplied AVD home so the watcher and
cleanup can verify the registration. An Expo AVD may put its data in the run’s
`$TMPDIR/avd` if the index points to that directory. On iOS, pass the assigned
simulator ID to keep the pinned model and runtime across arms. The proof uses
the same agent-device commands as the other arms.

## Task prompts

Future dispatches use the same outcome-focused task for both arms. Only the tool
choice and owned-device allocation differ. Worktree creation remains timed;
the source checkout has installed dependencies and reusable native outputs.
Stim's installed skill supplies its normal product workflow. The benchmark does
not prescribe warm/start/log commands, dependency-copy methods, background jobs,
or a repair location. Native tasks describe the required observable label or
identifier rather than the file and line to edit.

The launch-failure task is: "The app fails on launch. Reproduce it and capture
the runtime error before inspecting application source, fix it, and verify the repair."
It does not reveal the injected failure's category, token, or source location.

Both arms retain the same run-scoped agent-device evidence protocol: open,
record, verify Settings text, screenshot, retain the media, and close. These
commands are collection constraints, not instructions for solving the task.
Pinned tool versions, device configuration, sandbox boundaries, and the proof
endpoint remain controlled. A short task is not an unconstrained environment.

`meta.promptPolicy` records the new policy. Earlier recordings retain their
original validation contract and are not relabeled or rewritten by this change.

After a complete campaign passes export audit, replace the canonical website
results and retain a [timing-only campaign snapshot](../../docs/benchmark-history/README.md).
Do not snapshot individual retries or partial campaigns.

JavaScript proof combines the retained source edit with the isolated Settings
screen proof, not a second bundle request. A legacy bundle-watcher timeout is
retained as a warning only when independently observed app liveness and both
proofs succeed. Other watcher failures still invalidate the run. Control cleanup
discovers listening ports and stops only a verified Metro endpoint whose process
working directory is exactly the canonical run worktree.

## Machine-local layout

Create a benchmark root outside the repository with these entries:

```text
benchmark-root/
  bin/stim
  golden/
  pins.env
  targets.json
  runtime/node_modules/stim/
  results/
  state/
```

`bin/stim` is an executable shim for the pinned `stim` in `runtime`.
`pins.env` contains the exact fixture, CLI, agent-device, OS, Xcode, Node, and
CocoaPods values checked by `preflight`; use the keys read by `versionChecks`
in `driver.mjs`. `targets.json` defines this machine's timing expectations for
each platform, change, and arm:

```json
{
  "schemaVersion": 1,
  "machine": "Mac mini, Apple M4, 16 GB",
  "targets": {
    "android.native.stim": {
      "screenReadySeconds": 300,
      "platformCommandSeconds": 180,
      "ccacheMinHitRatePercent": 50,
      "runTimeoutSeconds": 600
    },
    "android.native.control": {
      "screenReadySeconds": 600,
      "runTimeoutSeconds": 900
    }
  }
}
```

Every dispatched cell needs an entry. `screenReadySeconds` is reported as a
performance target. A Stim platform command over `platformCommandSeconds`
also produces a measurement warning; a proven slow outcome remains valid.
`runTimeoutSeconds` terminates and invalidates a runaway agent. Keep
authentication and raw evidence out of Git.

Android native Stim cells also require `ccacheMinHitRatePercent`. Establish this
machine/scenario threshold from a verified warm compiler-cache probe before
dispatch; the example value is illustrative. Keep it fixed across models.
Collection records actual hits and misses, accepts proven artifact hits without
C++ compilation, and flags missing or below-target compiler-cache evidence. A
`stim android` invocation that exits 1 with a `STIM_NO_METRO` refusal and no
build phase output stays in the timeline but does not count as missing
compiler-cache evidence; another `stim android` invocation must still carry
compiler statistics or a proven artifact hit to establish cache performance.
Missing counters remain unknown and produce a warning.
Completed tool output triggers an immediate `CACHE ALERT` and preserves
`cache-alerts.json`. A flagged attempt stays in comparisons when its outcome
and evidence pass validation; retain the warning when reporting it.
When a completed build fails later during launch, collection can retain the
owned workspace's timestamped compiler statistics. A literal `cd` to that
worktree followed by `&& stim android ...; echo "EXIT=$?"` is also eligible;
additional commands, a different directory, or ambiguous status reports are not.

Android uses the `pixel_6` hardware profile, `hw.keyboard=yes`, and an 8 GiB
data partition in both arms. Golden validation requires all three creation
settings in the parked record and the actual AVD. Older single-setting pool
records require fresh preparation with the pinned release. Android golden
preparation and every preflight require a structured doctor report without cost findings. Repair the fixture with
`stim doctor --fix --platform android`, seed its shared caches, and verify
cross-worktree reuse before creating the golden. Preflight only inspects the
fixture; it never changes cache state during a timed cell.

Set the machine-local paths explicitly:

```bash
export STIM_BENCH_ROOT=/path/to/benchmark-root
export STIM_BENCH_FIXTURE=/path/to/clean-trailhead-checkout
export STIM_BENCH_WORKTREE_PARENT=/path/to/benchmark-worktrees
export STIM_BENCH_STIM_PACKAGE="$STIM_BENCH_ROOT/runtime/node_modules/stim"
export STIM_BENCH_CODEX_AUTH=/path/to/codex-auth.json
export STIM_BENCH_SKILLS_ROOT=/path/to/skills
```

`STIM_BENCH_CODEX_BIN`, `STIM_BENCH_CLAUDE_BIN`, and
`STIM_BENCH_AGENT_DEVICE_BIN` can pin non-default executable paths.
The Exact golden takes `@stim-cli/plugin-exact` from the Stim package under
test when it bundles it in `dist/plugins/exact` (`bundled`); otherwise, when
that Stim has `stim plugin add`, it installs the version `STIM_BENCH_EXACT_PLUGIN`
pins, default `1.0.0` (`npm`); otherwise that Stim's Exact support is built in
and the golden sets no plugin (`builtin`). `READY.json` records the source,
version and install integrity. Dispatch refuses a golden whose record, install
or `plugins` setting no longer matches with `Native golden pin mismatch:
exactPlugin`. To prepare it again, delete `READY.json` and `golden-stim-home`
in `$STIM_BENCH_ROOT/native/exact-ios`, then run prepare.

Preflight runs the pinned Stim shim through the same isolated login-shell
startup used by timed commands. Dispatch refuses a Stim version, executable,
or CLI digest mismatch and refuses a control shell that can resolve Stim.
Golden cache validation hashes the fixture with the pinned CLI's fingerprint
dependency, not the fixture's potentially different version.

Both arms may use persistent shell sessions or detached processes. Neither arm
is required to background its native build. Both preserve shell exit status and running-session handles when using code
wrappers, then poll finite jobs to completion before dependent commands. Long-lived
server sessions stay running and require readiness evidence, not an exit status. A
wrapper returning is not proof its shell process exited. Collection rejects Stim
start, platform, or dependency-install commands that overlap worktree warm or lack
proof of an earlier successful warm. Explicitly detached control processes retain
their separate PID/log monitoring.
Claude runs in one-shot print mode, which the coordinator does not resume after
a scheduled wakeup. Both arms set `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` and
`CLAUDE_CODE_DISABLE_CRON=1` so finite shell work stays in the active turn rather
than depending on a later notification. The available tools are restricted with
`--tools` to the same set as `--allowedTools`; auto-approval alone does not remove
scheduling tools. The environment settings are recorded in each run's profile.
Explicit shell detachment for servers remains available; agents
must check readiness and keep working in the current turn. See the
[Claude environment-variable reference](https://code.claude.com/docs/en/env-vars).

Unfinished shell commands remain in the audit with unknown completion. Claude
background-task submission is not command completion: a correlated terminal
TaskOutput result must provide the shell exit status before the audit accepts it.
The result fields follow the [Claude Agent SDK task-output schema](https://code.claude.com/docs/en/agent-sdk/python#taskoutput).

Both runners are launched through macOS `sandbox-exec` with a verified,
run-scoped policy. Configuration, golden files, coordinator evidence and
sibling worktrees/results cannot be read or written by the runner process tree.
Parent-directory listing is permitted. The current worktree, proof, temporary
files, runner home, selected tool runtime and configured shared Gradle/AVD/device
state remain accessible. Configured tool/cache paths cannot overlap golden,
results, coordinator state or worktree directories, including through symlinks.
Only the coordinator's selected run paths receive scoped exceptions. Dispatch
also refuses a policy that exposes the protected coordinator probes.
Launch-crash arms can read the original fixture's prepared dependencies and
build inputs so warmed dependency links remain usable. Original application
source stays hidden, and dependency writes remain denied.

`smoke stim` and `smoke control` verify real filesystem denials and the Codex
skill profile without running a model task. Timed dispatch repeats the same
checks before starting the clock and records the policy digest. This is a
macOS benchmark-data boundary, not a security sandbox for hostile code or
already-running native services. Unsupported hosts fail closed.

### iOS sandbox probes

Dispatch runs two untimed probes under the run's exact policy and refuses an
iOS run when either fails: a nested `sandbox-exec` applying
`(deny default)(import "system.sb")(allow file-read*)(allow process*)`, the
head of the profile SwiftPM applies to manifests and plugins, and `/bin/ps -p
<pid> -o lstart=` for process identity. These checks remain separate from the
filesystem isolation probes.

The macOS kernel refuses a nested `sandbox_apply` when the inner profile
compiles to a different sandbox. SwiftPM generates its profile per invocation,
so its manifest and plugin sandboxes cannot run under the benchmark policy.
Dispatch retains both results in `preflight.isolationCompatibility`; a refused
run has no `meta.json`, so it writes `isolation-compatibility.json` in the run
directory before failing. Requalify the toolchain with a real untimed build,
recording, and cleanup test before accepting a campaign.

Android launch-error control preparation carries dependencies and native outputs
but leaves out the root `android/build` directory. Its generated autolinking cache
contains absolute source-checkout paths and package checksums that survive a copy.
Gradle regenerates this metadata locally;
`android/app/build` remains available for native output reuse. Verify the generated
project and dependency roots belong to the run worktree before accepting a pilot.

## Run a cell

Prepare the platform golden, then dispatch, collect, and clean one cell:

```bash
node scripts/agent-benchmark/driver.mjs preflight
node scripts/agent-benchmark/driver.mjs prepare
node scripts/agent-benchmark/driver.mjs dispatch claude-sonnet-5-5 stim launch-crash sonnet-launch-crash
node scripts/agent-benchmark/driver.mjs collect /path/to/run-directory
node scripts/agent-benchmark/driver.mjs cleanup /path/to/run-directory
node scripts/agent-benchmark/driver.mjs report sonnet-launch-crash
```

Android is selected explicitly and remains a separate result block:

```bash
node scripts/agent-benchmark/driver.mjs preflight android
node scripts/agent-benchmark/driver.mjs prepare android
node scripts/agent-benchmark/driver.mjs dispatch claude-sonnet-5-5 stim javascript sonnet-android android
node scripts/agent-benchmark/driver.mjs dispatch claude-sonnet-5-5 stim launch-crash sonnet-android-crash android
```

Launch-error recovery uses the same injected JavaScript exception on both
platforms. Android control creates a fresh AVD from the pinned arm64 system
image and uses its exact serial for launch and log capture. The watcher records
the app process without requiring the native-change task's APK-label mutation;
validation still requires runtime error evidence before source inspection,
the exact repair, and Settings-screen screenshot/video proof.

Launch-error control can use runner-managed sessions for Metro, emulators, and
native commands; it does not have to daemonize shell jobs. It preserves the inherited Android SDK,
AVD, Gradle, and emulator-report locations so observation and cleanup use the
same metadata as the agent.

The pre-capture audit decodes shell quoting without executing it and recognizes
scoped setup operations, including local SDK tools, managed log pipelines, and
the assigned AVD's configuration edit. Unrecognized setup syntax is retained in
`diagnosis.setupWarnings` for review, not automatically treated as a failed task.
Review these commands before publication; a warning is not a safety approval.
Detected source inspection before completed runtime-error capture remains a hard failure,
with every offending command in `diagnosis.violations` and the first in `commandId`.
Version, isolation, warm ordering, device, exact repair, timing, screenshot and
recording gates remain unchanged. This heuristic audit does not prove arbitrary
shell programs are safe or replace the runner's filesystem isolation.
Build/launch pipelines ending in `tee` must enable `set -o pipefail` in the same
shell command. Without it, zero exit status proves only the log writer finished,
so the command cannot establish initial launch success.
The pipeline may follow `cd <worktree> && set -o pipefail && ...`. If it ends
with `; echo "PIPELINE_EXIT=$?"`, the captured output must contain exactly one
`PIPELINE_EXIT=0` line: the echo's own zero exit does not prove build success.
Retained launch-evidence rejections can be reviewed only when re-derived commands
prove successful launch, runtime-error capture, repair and Settings proof under their recorded prompt policy.
Ordinary commands may also append `; echo "EXIT=$?"`. The audit uses the single
captured status line, not the echo's exit code; missing or ambiguous reports do
not prove success. A retained warm-status rejection requires re-derived setup
checks, including warm completion before start or build, before publication.

A launch can finish before the JavaScript error reaches its log. For new runs,
actionable initial launch output satisfies capture without a second log query.
Otherwise the agent must obtain runtime error evidence before inspecting or editing
application source; polling strategy is not prescribed. An empty successful query
does not establish a diagnosis. Earlier runs still use their separate-capture contract.

`dispatch` creates and commits the broken fixture before the timed turn, gives
the agent the fixture checkout as its starting directory, and requires the
agent to create the measured run worktree itself. `collect` rejects source
inspection before launch/error capture, a missing exact repair, a missing
mismatched device, missing Settings-screen proof, failed Stim guide or warm
setup, dependency installation inside the timer, missing Gradle cache injection,
or an actual run timeout. Exceeded phase targets and missing diagnosis token
usage produce measurement warnings. The recovery mechanism is measured, not
prescribed.

Run `pnpm run test:bench` for the harness tests; they are excluded from
`pnpm test`, `test:unit` and `test:integration`. CI runs them when the harness
or its inputs change, and always on manual and full-suite runs.

Run the self-tests before a campaign:

```bash
node scripts/agent-benchmark/driver.mjs selftest-device-targeting
node scripts/agent-benchmark/driver.mjs selftest-agent-device-isolation
node scripts/agent-benchmark/driver.mjs selftest-launch-crash
node scripts/agent-benchmark/driver.mjs selftest-android
node scripts/agent-benchmark/driver.mjs selftest-runner-timeout
```

## Export reviewed evidence

`scripts/export-benchmark-viewer.mjs` verifies the retained transcript, app proof,
Settings screenshot, recording, and cleanup before creating portable website
artifacts. It does not modify coordinator records.
Directory and worktree inventories are omitted from public command output;
the command and its timing remain visible.

A reviewed executable-lookup session correction can be supplied beside a run as
`lookup-audit-correction.json`. It binds the run ID, original record hash,
command-log hash and count, and the corrected `run-guards.mjs` source hash using
`schemaVersion`, `runId`, `originalRecordSha256`, `commandsSha256`, `commandCount`,
and `correctionSourceSha256`. Export matches every command against the retained
events and reruns the current session audit. It can clear only the sole
`agent-device-run-session-not-applied` reason; every evidence check still applies.
Keep the original verdict and correction provenance private, outside Git.

Literal unscoped screenshot/snapshot attempts that report `SESSION_NOT_FOUND`
without reaching a device remain visible in timing but do not fail isolation.
Successful unscoped reads, explicit device/session overrides and ambiguous
multi-command results still fail the audit.

For launch-error runs, `launch-error-audit-review.json` records a review of each
unrecognized setup command. It contains `schemaVersion: 1`, `runId`,
`originalRecordSha256`, `metaSha256`, `policySha256` (the launch-crash audit source),
`shellParserSha256` (run-guards), and ordered `commands` entries with `commandId`,
the exact `command`, and a nonempty `assessment`. Export re-derives diagnosis,
recovery and diagnosis-time usage from hash-verified retained evidence. A review
can clear setup-syntax rejection and its missing-diagnosis/usage consequences.
Persisted tool output counts as runtime evidence only when a prior successful
log command names the exact file subsequently read. Diagnosis uses the later
read's timestamp, not the truncated preview. A masked Android Expo pipeline can
use a subsequent read of its exact build log as launch confirmation only when
that output reports both build success and opening the app.
Read-only agent-device help and `--version` do not need a session. An auxiliary diagnostic
session must use the exact run namespace and state directory, open the assigned
device, and close successfully before the pinned proof session opens. Its
`auxiliarySessions` review entries name each `session` and a nonempty `assessment`.
Default or foreign sessions, device overrides, missing closure and daemon
interference remain failures.

An iOS `Podfile.lock` update is reviewable only when every difference is a valid
`SPEC CHECKSUMS` value for an existing pod. Dependency versions and all other
content must match. Collection retains base/final lockfiles and the exact repaired
source under `raw/`, with hashes in `auxiliary-audit-evidence.json`. A review's
`sourceChanges` contains that file's `evidenceSha256` and an `assessment`; export
checks every retained hash, the original source hash and checksum-only semantics.
It cannot clear other source changes, dependency changes or source-before-capture
violations. Valid runs with benign setup warnings publish with those warnings
without separate review. Auxiliary sessions and evidence corrections still
require review before publication. The original
`run.json` is never rewritten, and review records stay private.

The coordinator may adjudicate source-inspection false positives with
`diagnosticCommands` entries containing the exact `commandId`, `command`, and
an `assessment`. Read the captured command and output before approving one:
log search patterns and error-response files are diagnostics, but actual app
source access before runtime capture remains invalid. This is an explicit
manual classification, not a claim that the shell heuristic proves safety.
Reviews are bound to the original record, metadata and current audit code;
each diagnostic entry must also appear in the reviewed setup command set.

A runner timeout after completed task evidence can be reviewed with a
`completion.assessment`. The original deadline does not move: repair, Settings
proof, recording copy, session close and every captured command must finish
before it. A missing or late proof, a running command, or a different runner
failure still rejects the run. The final conversational response is not a task
completion requirement; its timeout remains recorded in the private evidence.

Both arms keep temporary build outputs under the supplied run-scoped `TMPDIR`
on the benchmark volume. Confirm enough free space for a fresh simulator on
the host volume before dispatch; disk-exhausted attempts are invalid evidence.

### Android AVD locations

The watcher asks the selected emulator for its AVD directory, then checks the
canonical configuration and name index within the configured AVD home or that
run's directory. A control run may use its own `ANDROID_AVD_HOME` under the run
directory. The recorded configuration path also guides collection and cleanup;
cleanup revalidates it before deleting the exact run-owned AVD. Unknown paths,
changed indexes, and model or system-image mismatches still refuse validation.

See [the standalone native campaign](./NATIVE.md) for native iOS, Android, and
macOS runs, emulator lifetime, and independent verification.
