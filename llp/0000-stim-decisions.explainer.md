# LLP 0000: Decisions in force

**Type:** Explainer
**Status:** Active
**Systems:** Repo
**Role:** Root
**Author:** Janic Duplessis / Claude
**Date:** 2026-11-12

## What Stim is for

Stim gives coding agents an isolated development and testing environment for
each workspace. It runs React Native and Expo apps on iOS and Android, native
iOS apps built with Xcode, native Android apps built with Gradle, Exact apps
on iOS simulators, and SwiftPM development apps on macOS. It opens web apps
in a workspace-owned Chrome session using a running web server.

Stim manages the devices and app sessions it starts, reserves a Metro port
for workspaces that use Metro, caches eligible native builds, and captures
structured logs. It reclaims disk space from build outputs, caches, and
devices under its cleanup rules. [AGENTS.md](../AGENTS.md) holds the rules for
changing this repository.

## What a decision document is

A document in `llp/` states a rule that is in force today, in the present tense,
with the reason for it. The reason is the part an agent cannot recover from the
code: the failure it prevents, or the trade the maintainer chose. Each document
covers one area, rule first, then the reason, then the maintainer's words with
their date where the maintainer decided it, then links to the issue and the
code.

A decision document is not a design. `docs/specs/` holds designs written before
a feature was built; they record what was proposed and are not kept current. A
decision document is edited whenever its rule changes, so it always describes
`main`. When a document and the code disagree, the code is the fact and the
document is the bug, unless the document marks the rule as planned.

For a rule decided but not yet on `main`, add a line like `Planned: #123`
next to the description. Use one line per issue or pull request in this
repository. When the work closes, update the rule and remove the marker.
Keep history in the issue and commits.

The [LLP planned work workflow](../.github/workflows/llp-planned.yml) checks
these numbers against GitHub weekly and on demand. A failure names the file
and line to update. The workflow is advisory, including when run on a pull
request branch. For Planned work, local lint checks the marker format.
Maintainer decision: "yes to rest", 2026-11-12.
[Decision trial follow-up](https://github.com/appandflow/stim/issues/5532#issuecomment-6819290752).

## How to read them

Before changing an area, read the documents whose **Systems:** line names it.
`grep -rl "Systems:.*Cleanup" llp/` lists the cleanup decisions. Use these
labels consistently in document headers.

- Repository guidance uses `Repo`.
- Cleanup and state use `Cleanup`, `Claims`, and `Fingerprint`.
- Worktree creation uses `Worktrees`.
- Native and development builds use `Builds`, `Exact`, `EAS`, `Signing`, and `Metro`.
- Runtime ownership uses `Devices` and `Hosted devices`.
- Test runs use `Tests`.
- Connections and services use `Desktop`, `Engine`, `Server`, `Transport`, and `Web shares`.

Code that implements a rule an agent might otherwise simplify away carries a
comment pointing at its section:

```text
// @ref LLP 0003#rung-9-runs-only-at-critical -- tool caches cost every project a re-download
```

`LLP 0003` is the file `llp/0003-*.md`; `#rung-9-runs-only-at-critical` is a
heading in it, in GitHub's slug form. Stim writes the gloss after `--`, since
source files are ASCII-only.

## How to change them

A pull request that implements a new maintainer decision adds or edits the
document in the same pull request. Quote the maintainer in the form `AGENTS.md`
defines for approved product decisions: the words `Maintainer decision:`, the
maintainer's words in double quotes exactly as written in the cited issue or
pull request comment, then the date. A rule an agent or reviewer chose is
recorded as such, with the issue or pull request that settled it, never as the
maintainer's.

A new document takes the next free number; numbers are never reused. The header
needs `Type`, `Status`, `Systems`, `Author` and `Date`, and the filename ends in
the type (`.decision.md`). `scripts/ref-check.mjs`, run by `pnpm run lint`, fails on
a missing document, a missing section, a malformed header or a reference to a
file that does not exist. It does not judge whether a document still matches the
code. It reads `@ref` followed by a space as a reference in every file git
lists except `.json` files, and only inside `<!-- -->` comments in Markdown, so
prose in code, a guide or a fixture that writes `@ref` and a space fails lint;
write it in backticks or without the space.

This repository uses the [Linked Literate Programming format](https://github.com/ccheever/llp)
and its `@ref` comments. Stim's Node checker validates the subset used in this
repository. Issues, claims, pull requests and the fresh review in `AGENTS.md`
govern the workflow.

## Documents

- [LLP 0001](./0001-disk-pressure-levels.decision.md) covers disk pressure levels and what each deletes.
- [LLP 0002](./0002-cleanup-never-deletes.decision.md) covers what cleanup never deletes, and failing closed.
- [LLP 0003](./0003-tool-caches.decision.md) covers caches of tools Stim does not own.
- [LLP 0004](./0004-discovered-checkouts.decision.md) covers checkouts Stim never ran in.
- [LLP 0005](./0005-cargo-target.decision.md) covers Cargo `target/` directories.
- [LLP 0006](./0006-build-headroom.decision.md) covers making room before a build.
- [LLP 0007](./0007-claims-and-child-cleanup.decision.md) covers claims and child cleanup.
- [LLP 0008](./0008-machine-authentication.decision.md) covers machine authentication and pairing.
- [LLP 0009](./0009-build-offload.decision.md) covers build offload and worker services.
- [LLP 0010](./0010-hosted-devices.decision.md) covers hosted runtime ownership and connections.
- [LLP 0011](./0011-web-shares.decision.md) covers web share exposure and lifetime.
- [LLP 0012](./0012-desktop-engine.decision.md) covers stim Desktop and the matching-home engine.
- [LLP 0013](./0013-owned-devices.decision.md) covers owned devices, pools, and leases.
- [LLP 0014](./0014-native-builds.decision.md) covers native build invocations, artifacts, and signing.
- [LLP 0015](./0015-compatibility-removals.decision.md) covers the compatibility mechanisms that ended in 2.0.
- [LLP 0016](./0016-stimd-managed-tunnel.decision.md) covers the managed tunnel that stimd runs.
- [LLP 0017](./0017-macos-app-supervisor.decision.md) covers why the macOS app keeps its supervisor while the other long-lived children run in stimd.
- [LLP 0018](./0018-children-that-outlive-stimd.decision.md) covers which children stimd may own, and the helpers of the dev server and the physical iPhone console.
- [LLP 0019](./0019-stimd-device-logs.decision.md) covers device log streams across a stimd crash, an update and a logs worker failure.
- [LLP 0020](./0020-test-offload.decision.md) covers worker test approval, test slots, and the local `stim test` command and its test kinds.
- [LLP 0021](./0021-stimd-reliability.decision.md) covers stimd exit records, the crash hold and handovers with no successor.
- [LLP 0023](./0023-public-api.decision.md) covers what the `stim` package exports as public API, the frozen plugin kinds, the JSON rule and the API report gate.
- [LLP 0024](./0024-fingerprint-package-copies.decision.md) covers how installed package copies become fingerprint inputs.
- [LLP 0025](./0025-agent-evals.decision.md) covers the on-demand agent eval runner, its scripted `stim` and its graders.
- [LLP 0026](./0026-printed-remedies.decision.md) covers where the guidance for a refusal lives: the remedy a command prints, and the few procedures `stim guide errors` keeps.
- [LLP 0027](./0027-workspace-services.decision.md) covers workspace services: how Stim starts, idles, revives and tears them down.
- [LLP 0028](./0028-stim-home-layout.decision.md) covers folder names in the Stim home: the `*.noindex` churn folders and how an existing home renames them.
- [LLP 0029](./0029-worktree-add.decision.md) covers `stim worktree add`, its `--refresh` step, and cloning the source checkout into the new worktree.
- [LLP 0030](./0030-command-progress.decision.md) covers the progress lines a long-running command prints on stderr, and how an acting gc streams them from stimd.
- [LLP 0031](./0031-fingerprint-install-scripts.decision.md) covers the install scripts the native build key counts as text, and what the key does not prove about the install.
- [LLP 0032](./0032-claude-worktree-hooks.decision.md) covers Claude Code worktree hooks: when `stim doctor` reports them, how `stim doctor --fix` installs them, and how they invoke `stim`.
- [LLP 0033](./0033-evaluator-output-redaction.decision.md) covers how Stim redacts secret-looking and long environment values from failed fingerprint evaluator stderr.
- [LLP 0034](./0034-status-scope.decision.md) covers marking the current workspace in `stim status --json` and narrowing output with `stim status --current`.
- [LLP 0035](./0035-fingerprint-source-skips.decision.md) covers how `fingerprint.config.js` `sourceSkips` removes parts of the app config from the native build key.
- [LLP 0036](./0036-windows-apps.decision.md) covers `stim windows`, owned Windows app staging, Job Object supervision, and `windows.*` project settings.
- [LLP 0037](./0037-linux-apps.decision.md) covers `stim linux`, owned Linux app staging, POSIX process-group supervision, and `linux.*` project settings.
- [LLP 0038](./0038-devicerouter.decision.md) covers the opt-in Callstack DeviceRouter remote backend (`--remote devicerouter`), its spend/duration caps, session isolation, and teardown.
- [LLP 0039](./0039-build-history.decision.md) covers `$STIM_HOME/builds/daily.json`, the per-day build rollup folded on ledger eviction, and `stim stats --since`.
- [LLP 0040](./0040-android-apksim.decision.md) covers the experimental Android APKSim runtime, its supervisor and sandbox ownership.
- [LLP 0041](./0041-storage-directory.decision.md) covers `storage.dir`: what moves to another disk, the check that cannot block, and why there is no fallback.
