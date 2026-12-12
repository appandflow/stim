# @stim-cli/agent-driver-argent

The [Argent](https://github.com/software-mansion/argent) driver for Stim local
and hosted iOS/Android sessions, enabled on hosting Macs via
`hosting.agentDriver: auto` or `hosting.agentDriver: argent`:

- `@stim-cli/agent-driver-argent/local` exports `argentLocalDriver`, the
  processes `stim status` reports as Argent. It imports nothing at run time.
- `@stim-cli/agent-driver-argent/call-log` exports `argentCallLogPath`, the
  MCP call log `stim logs --source agent --follow` watches.
- `@stim-cli/agent-driver-argent/actions` exports `createArgentActionReader`,
  which turns Argent's MCP call log into `stim logs --source agent` records.
- `@stim-cli/agent-driver-argent/doctor` exports `argentDoctorFinding`, the
  `argent-call-log` doctor note.
- `@stim-cli/agent-driver-argent/plan` exports `planArgent`, `argentArgs`,
  `argentHelpOrVersion`, `prepareHostedArgentClientArgs`, and `planHostedArgent`,
  the pure argument planner and safety policy for local and hosted `stim argent`.
- `@stim-cli/agent-driver-argent/argent-bin` resolves the `argent` executable
  on a hosting Mac (`STIM_ARGENT_BIN`, `PATH`, or fixed install folders).

Stim loads `actions`, `doctor`, `plan`, and `argent-bin` only for the commands
that use them. Stim bundles the package; it is not published on its own.
