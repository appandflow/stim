# @stim-cli/agent-driver-agent-device

The [agent-device](https://github.com/callstack/agent-device) driver for Stim
local and hosted sessions (iOS, Android, and macOS), enabled on hosting Macs via
`hosting.agentDriver: auto` or `hosting.agentDriver: agent-device`.

- `@stim-cli/agent-driver-agent-device/plan` exports the pure command planner,
  local macOS scoping (`--platform macos`, `--surface app` on `open`, isolated `bundleId`),
  and hosted RPC safety policy (`planHostedAgentDevice`, `prepareHostedAgentDeviceClientArgs`).
- `@stim-cli/agent-driver-agent-device/agent-device-bin` resolves the
  `agent-device` executable from `STIM_AGENT_DEVICE_BIN` or fixed install folders.
- `@stim-cli/agent-driver-agent-device/local` exports `agentDeviceLocalDriver`,
  the [local driver](../agent-driver/README.md#local-drivers) Stim reads for
  `stim status` and device activity.
