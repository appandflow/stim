# @stim-cli/agent-driver

The shared contracts for Stim's hosted (`device-host.agent.exec` RPC) and
[local](#local-drivers) agent drivers. `stim-server` bundles the first-party
drivers and gates them with the hosting Mac's `hosting.agentDriver` setting
(`none`, `auto`, `agent-device`, or `argent`):

- [`@stim-cli/agent-driver-agent-device`](../agent-driver-agent-device/README.md) (iOS, Android, macOS)
- [`@stim-cli/agent-driver-argent`](../agent-driver-argent/README.md) (iOS, Android)

## Hosted RPC contract

Declare `"stimPlugin": { "kinds": { "agent-driver": 2 } }` in `package.json`.
A driver module exports:

```js
export const id = 'my-tool';
export const platforms = ['ios', 'android'];
export function available(env) {
  return false;
}
```

Hosted commands mirror `stim agent-device` and `stim argent` directly over
`stim-server`'s authenticated `device-host.agent.exec` RPC connection (Tailscale
or LAN), with no client-side remote-config secret file, bearer token, or HTTP
reverse proxy.

## Local drivers

A `LocalAgentDriver` describes a tool an agent runs on this machine. Stim
bundles `agentDeviceLocalDriver` from `@stim-cli/agent-driver-agent-device/local`
and `argentLocalDriver` from `@stim-cli/agent-driver-argent/local`, and reads
them in process for `stim status` and device activity.

## Contract tests

```js
import { runAgentDriverContract } from 'stim/plugin';

const results = await runAgentDriverContract({
  reference: 'my-tool-driver',
  baseDir: process.cwd(),
  id: 'my-tool',
  env: { PATH: '' },
});
```
