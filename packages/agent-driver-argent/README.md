# @stim-cli/agent-driver-argent

The [Argent](https://github.com/software-mansion/argent) local driver. It
implements the local contract of
[`@stim-cli/agent-driver`](../agent-driver/README.md#local-drivers):

- `@stim-cli/agent-driver-argent/local` exports `argentLocalDriver`, the
  processes `stim status` reports as Argent. It imports nothing at run time.
- `@stim-cli/agent-driver-argent/call-log` exports `argentCallLogPath`, the
  MCP call log `stim logs --source agent --follow` watches.
- `@stim-cli/agent-driver-argent/actions` exports `createArgentActionReader`,
  which turns Argent's MCP call log into `stim logs --source agent` records.
- `@stim-cli/agent-driver-argent/doctor` exports `argentDoctorFinding`, the
  `argent-call-log` doctor note.
- `@stim-cli/agent-driver-argent/plan` exports `planArgent`, `argentArgs` and
  `argentHelpOrVersion`, the pure argument planner and safety policy for
  `stim argent`.

Stim loads `actions`, `doctor` and `plan` only for the commands that use them.
Stim bundles the package; it is not published on its own.
