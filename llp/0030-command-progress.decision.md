# LLP 0030: Long-running commands report progress

**Type:** Decision
**Status:** Active
**Systems:** Repo, Cleanup, Engine
**Author:** Claude
**Date:** 2026-11-29

Maintainer decision: "I feel like any command that can take long time should report some progress", 2026-11-29.
Maintainer decision: "Brief and agent friendly like build", 2026-11-29.
[Issue #6669](https://github.com/appandflow/stim/issues/6669).

## A long command prints phase lines on stderr

A command whose normal run can take more than a few seconds prints a line on
stderr when each phase starts, then its result or a summary line when it ends. The line is the
one native builds print: `phaseLine(label, text)` from
[`command-output.ts`](../packages/stim-cli/src/command-output.ts), a short
label padded to a column, then the step. A new long loop prints its count with
the phase, not a line per item; gc's existing line per action and per kept entry
predates the rule and stays. Lines are whole lines: no spinner, no carriage
return redraw, since agents read the output line by line, and no check for a
terminal, since an agent's stderr is never one.

Progress goes to stderr in plain and JSON mode alike, so the stdout contracts
in invariant 7 of `AGENTS.md` hold: an empty stdout stays empty and a JSON
command still prints one payload.

Reason: an agent or a person cannot tell a slow run from a hung one when a
command prints nothing for minutes, as `stim gc` did on a machine with a few
hundred registered projects.

## An acting gc streams the stimd pass's lines to every request

An acting `stim gc` runs on this home's stimd, so its phases happen in another
process. The client asks for them with `progress: true` on `gc.run`; stimd then
sends every line the pass's operation writes, as stderr `gc.output` messages
beside `gc.action`, and still writes them to its own log. A
stimd that predates this ignores the field and sends none, and stimd sends none
to a client that did not ask, because an older client fails the request on a
message it does not expect. A request that joins a pass already under way hears
the pass's lines from the point it joined, after one line saying it joined. A
pass of the tick or the lane prints none, so a request that joins one hears only
that line and the actions.

The phase lines come from `runMaintenanceAtLevel`'s `onPhase`, which only the
acting pass passes, and `runGcPass` adds the summary; the phase lines the gc
probes already printed (worktree checks, Gradle and watchman) and its setting
warnings ride along. `stim gc --dry-run` and the storage report print what they
printed before.

## Code

- [The phase line](../packages/stim-cli/src/command-output.ts) and [gc's helper for it](../packages/stim-cli/src/commands/gc/progress.ts).
- [The phases of a maintenance run](../packages/stim-cli/src/stimd/passes/level-run.ts) and [the acting pass's summary](../packages/stim-cli/src/commands/gc.ts).
- [The fan-out to every request on a pass](../packages/stim-cli/src/daemon/disk-owner.ts), [the passes thread](../packages/stim-cli/src/stimd/threads.ts) and [the client's opt-in](../packages/stim-cli/src/daemon/client.ts).
- [The engine store's fetch and self-test lines](../packages/stim-cli/src/engine-store/promote.ts) and [`stim remote update`'s wait line](../packages/stim-cli/src/commands/remote-update.ts).
