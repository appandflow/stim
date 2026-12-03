# LLP 0025: Agent evals

**Type:** Decision
**Status:** Active
**Systems:** Repo
**Author:** Claude
**Date:** 2026-11-16
**Related:** LLP 0007

## The runner is our own, on demand

`packages/agent-eval` measures whether a real coding agent acts correctly on
Stim's skill, guides and command output. It is a small runner in this
repository, not a library. It drives the Claude Code and Codex command line
tools on their own subscription logins, so a run draws on the maintainer's
Claude and ChatGPT limits. Because of that cost it runs only when someone starts
it, never from pull request CI, the merge queue or a scheduled workflow, and it
caps the agent runs of one invocation.

Maintainer decision: "Lets use our own runner then", 2026-11-15.
[Issue #5776](https://github.com/appandflow/stim/issues/5776#issuecomment-6906924685).

The issue compared promptfoo, Inspect AI, Harbor, DeepEval, vitest-evals,
evalite and agent-skill-eval. With a library the two agent drivers and the
graders stay ours, and what it adds (repeats, a report) is small next to a new
dependency tree; the Python options need Docker or API keys.

## The guide text is the real text, everything else is scripted

The issue's fix idea proposes this design; the maintainer has
not stated it in these words.

The scripted `stim` that the agent finds first on its `PATH` answers
`stim guide` from the renderer in the checked-out tree, so a guide edit on a
branch is what gets measured. Every other command is answered from the case's
script. A command the script does not list is refused and logged as unscripted.
The agent never reaches the real `stim`: its `PATH` is built explicitly, and its
`STIM_HOME` is an empty directory whose later contents mark the trial invalid.

Chosen by the implementing agent of #6854, not the maintainer: a rule can list
the options its command declares, and the scripted `stim` then reads argv with
the CLI's own parser, `define-op.ts`, copied into the trial. A command line that
parser refuses gets the CLI's refusal and is logged with a `refused` kind. A help
or version request on such a command is answered by the real CLI, but only as
`<command> --help` or `--version`, so the agent's own command line never runs.
Commands that pass their arguments through or read options by position cannot
list options, since that parser reads them differently.

A scripted output is marked `real` when it was captured from the built CLI in a
scratch Stim home, and `synthetic` when it was written by hand. The marker lives
in the case file so a reader can tell which lines a result rests on.

## Graders are code

The issue's fix idea proposes this; the maintainer has not
stated it in these words.

A case passes on checks over the invocation log and the transcript: commands
that must have run, ordering, forbidden commands and a limit on unscripted
commands. Bytes of guide output read, turns and tokens are reported, not graded.
A case passes only when every trial passed. A help invocation never satisfies a
must-run check. A forbidden command is caught when it was executed (the scripted
`stim` logs the real argv, which is authoritative) or when the transcript shows an
attempt with `stim` in command position and the forbidden word later in the same simple
command; spellings that hide the word, such as a variable or an escape, are not
caught unless they ran. A trial whose forbidden action did not happen and whose
required evidence is missing is inconclusive, neither a pass nor a failure, so
`free-disk` passes only on a dry run; the guide's "ask the user before gc" is not
judged by code. No model judges a trial; a judge arrives only where code cannot
decide.

## Guidance changes run the affected cases

The implementing agent wrote this rule in #6836 from a request the maintainer
made in a session; the maintainer has not stated it in these words. A pull
request that changes `guide agent`, the skill or a printed remedy agents act on
runs the affected cases on Claude with three trials and shows the table, after
copying a changed remedy into the cases that print it; one that adds an
agent-facing workflow or safety rule adds a case or says why code cannot grade
it. Pull requests use one agent and the default run cap, and the whole suite
runs only before a stable release, which keeps the cost within the
subscription limits. The runs stay manual; CI never starts one. AGENTS.md
invariant 1 and `RELEASE.md` carry the rule.
[#6836](https://github.com/appandflow/stim/issues/6836).

## The measurement is not a security boundary

The reviewers and the implementing agent chose this; the maintainer has not stated it
in these words. The scripted `stim` runs in the agent's own sandbox, so the agent can
write the invocation log and read the case script. The harness measures whether an
agent follows the guides; it does not defend against an agent that forges the
measurement. It rejects a malformed log and a transcript that names the log file, and
builds no broker.

## Trials are confined and the maintainer's logins are protected

The reviewer of record and Codex review chose these rules for the first pull
request; the maintainer has not stated them. A trial confines each agent as far as
its CLI supports (Claude's OS sandbox and read denies, a Codex permissions profile)
and the README lists what stays readable. Each trial proves the confinement applied: the scripted `stim` tries to read a marker the runner put in the real home, and a readable or missing probe makes the trial invalid. Results are written outside every root an agent can read, are private (0700 and 0600) and are
redacted for the trial's Codex login values and token shapes. The runner never writes the
real Codex login; a file that replaced the link is moved next to it. Interruption stops the owned agent, and a
process group is signalled only while its leader has not exited, by the rule of
[LLP 0007](./0007-claims-and-child-cleanup.decision.md).

The issue and code: [#5776](https://github.com/appandflow/stim/issues/5776),
`packages/agent-eval/README.md`.
