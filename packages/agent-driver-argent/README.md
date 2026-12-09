# @stim-cli/agent-driver-argent

The [Argent](https://github.com/software-mansion/argent) local driver. It
implements the local contract of
[`@stim-cli/agent-driver`](../agent-driver/README.md#local-drivers): the
processes `stim status` reports as Argent, the `argent-call-log` doctor note,
and the reader that turns Argent's MCP call log into `stim logs --source agent`
records.

Stim bundles it; it is not published on its own.
