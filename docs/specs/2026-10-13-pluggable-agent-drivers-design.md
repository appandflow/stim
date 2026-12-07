# Pluggable hosted agent drivers

Date: 2026-10-13. Status: implemented for agent-device; Argent researched and
not shipped. Issue: #3682.

## Summary

stim-server starts the tool a client's coding agent drives hosted apps with
through a driver contract, `@stim-cli/agent-driver`, instead of a hard-coded
agent-device adapter. agent-device moves into its own package,
`@stim-cli/agent-driver-agent-device`, with no behavior change.
`hosting.agentDriver` names a registered driver or `none`. The grant and access
payloads carry any driver name, so a client that knows a driver can use it and
an older client degrades to `none` with a notice.

The design mirrors the cache provider contract in `@stim-cli/cache` and
`@stim-cli/cache-s3`: a versioned module shape, a loader that never throws,
and a contract test kit.

## Motivation

agent-device is one of several tools that drive simulators and emulators for
agents. The hosted path named it in the server's driver construction, the
grant union, the client's remote config writer and the archived action reader,
so adding a second tool meant editing all of them.

## Scope

In: the contract package, moving agent-device behind it, a registry in
stim-server and in the CLI, the open grant and access payloads, and an action
reader capability.

Out: optional installs of driver packages, third-party driver packages,
project-scoped drivers, and the CLI's own reader of a workspace's local
agent-device actions (`stim logs --source agent`), which reads the
workspace's own `AGENT_DEVICE_STATE_DIR` rather than a hosted driver.

## Contract

A driver package declares `"stimPlugin": { "kinds": { "agent-driver": 1 } }`
and exports `id` and `createAgentDriver({ env, stateDir, claimRoot, device, host })`,
which returns the `HostedAgentDriver` that `HostedAgentHost` already
reference-counts: `start`, `stop`, `issue`, `revoke`, `target` and `onExit`,
named `id`. Every argument and result is structured-clone-safe data. `target`
names the driver's own loopback listener, to which stim-server proxies each
authenticated request; `onExit` returns a function that stops the listener. The host keeps
every policy decision: which client and session may use a grant, the tailnet
node pin, restarts and teardown order. The driver confines each forwarded
request to the one app or device it issued the grant for.

`host` holds the engine members a driver uses for ownership. `claims.take`,
`childPending`, `setChild`, `clearChild` and `release` take and update an
exclusive claim at a root the driver names, identified by an id; `take` also
reports the child that a reaped holder recorded. `claims.stopStale` stops the
recorded children of claims whose owner is gone and removes those claims, and
`claims.removeCommand` gives the command a refusal prints. `processes.capture`,
`inspect` and `stop` capture a process identity, check it, and signal it only
while it is the same process. Claims are taken for the stim-server process, and
liveness, survey and reaping stay in core's ownership claims; a state the host
cannot establish rejects with a message that names the claim and its remove
command. The driver spawns its own children and has the host capture their
identities. The host is scoped to one driver: it takes claims only at
`claimRoot` or inside `stateDir`, and signals only identities it captured or
found recorded on a claim it took. In the kit worker each member call crosses
the `MessagePort` as a request and a reply; when the worker goes away, the host
stops the children recorded on the claims it still holds and releases them,
keeping and reporting any it cannot resolve.

Two capabilities are optional:

- `client`, run by the CLI on the Mac that placed the app. It turns a grant
  into the contents of the file Stim writes beside the placement as
  `<id>-remote.json`,
  written with mode 0600, and a command that names the file. The command never
  carries the token. agent-device's client writes the same
  `agent-device-remote.json` as before.
- `recover`, which stops what a driver run left behind for a stim-server
  process that is gone.

Stim reads a driver's recorded agent actions from `<id>/sessions` in a
workspace or archive directory itself, so existing archives read the same.

`loadAgentDriverModule` and `loadAgentDriver` import a module under a
10-second deadline and resolve to `{ unavailable: reason }` for a failed or
slow import, another kind integer or `id`, a throwing factory, or a driver
under another name. `runAgentDriverContract` loads a module in a worker thread
and checks the host-independent behavior every driver needs: idempotent `stop`
and `revoke`, a refused `issue` before `start`, no `target` without a grant, an
`onExit` that stops, an error with code `agent-driver-unavailable` from `start`
when the tool is missing, and a client file that keeps the token out of the
command.

The grant and lease types stay in `@stim-cli/core/state`, which owns the wire
payloads and their parsers; the contract package imports them as types only.

## Resolution

Drivers are machine scope. stim-server is a machine daemon bundled in Stim
Desktop, so it resolves drivers from its own dependencies, never from a
project. stim-server and the CLI each keep a registry of the first-party driver
packages they depend on and import a package only when its driver is needed.
`BUILTIN_AGENT_DRIVERS` in core lists the same names, and
`HOSTED_AGENT_DRIVERS`, the setting's choices, is `none` followed by them.

The driver for a hosted macOS app keeps its state and claim under the server
home, at `server/<driver>` and `server/<driver>.claims`. A hosted device
session's driver keeps them under the session area, at
`device-host/sessions/<id>/<driver>` and `<driver>.claims`. For agent-device
these are the paths it used before. When a device session stops, stim-server
tears down the driver whose claim root exists in that session's area, or the
configured driver when none does, so a setting changed while a session ran
still releases the old driver's daemon. A claim root stays after its claim is
released, so this matches the earlier unconditional agent-device teardown for
any session agent-device ran in. A session no registered driver ran in stops
without a driver even when the setting names an unknown one.

A driver that is named but fails to load leaves the app with
`{ "driver": "none" }` and a generic notice. The load reason, which can name
paths and the user name on the hosting Mac, goes to stim-server's stderr only.
A setting naming no registered driver also leaves the app with `none`, with a
notice naming the setting's value.

## Payloads

`HostedAgentGrant` is `{ driver: "none" }` or a grant whose `driver` is any
lowercase name, with `path`, `token`, `scope` and an optional `lease`. A lease,
when present, is validated as before. `HostedAgentAccess` is
`{ driver: "none", setting }` or `{ driver, remoteConfig, command }` for any
driver name. A client that has no driver for a grant's name reports that the
host offered agent control it does not support and records `none`, as it did
for an unknown name before.

## Argent

Argent (`@swmansion/argent`, software-mansion/argent; written against 0.28.0,
facts below rechecked against 0.37.2) fits the transport half of the contract:
its tool-server is an HTTP daemon with bearer-token authentication,
`ARGENT_PORT=0` picks a free port and prints it, and its clients reach a remote
tool-server through `ARGENT_TOOLS_URL` and `ARGENT_AUTH_TOKEN`, keeping a path
prefix. It does not fit the confinement half, and it is not shipped:

- The tool-server has no daemon-side policy Stim can grant: no lease, device
  allowlist or command allowlist. `list-devices`, `boot-device`,
  `stop-all-simulator-servers`, `update-argent`, `stop-metro`, `/upload` and the
  debugger tools, which take a loopback Metro port, reach the whole hosting
  Mac. Confinement would rest entirely on Stim rewriting per-tool bodies. Since
  0.36.0 a call that sends a session (`ARGENT_SESSION`, or the MCP
  connection's) claims, in the tool-server's memory, the devices it names or
  picks, and another session's call on a claimed device is refused. A claim
  lapses about 60 seconds after its session's last call, or sooner when the
  session releases it (Argent's `docs/reference/tools.mdx` has the full
  lifecycle). A call without a session is never refused.
- Since 0.36.0 the tool-server sets `DYLD_INSERT_LIBRARIES` in a simulator's
  launchd only once a tool call targets that simulator, and its 10-second poll
  re-arms that simulator after a reboot or failure
  (`tool-server/src/utils/simulator-watcher.ts`, `utils/ios-host.ts`).
  `ARGENT_SIMULATOR_WATCH_UDIDS`, a comma-separated list, limits which
  simulators the watcher arms; an empty value arms none. It filters only the
  watcher: a tool that starts native devtools itself is not subject to it. A
  hosted session's tool-server leaves other simulators alone until a call
  reaches one, and a call can name any simulator, or let a tool such as
  `e2e-execute` pick a booted one. The exception is a simulator that a device
  provider descriptor in `<argent-home>/providers/` claims without granting
  `native-devtools`: Argent then refuses tools that need it, though it may
  still inject before it reads a new descriptor, and a descriptor cannot cover
  simulators Stim does not know about.
- Since 0.36.0 tool-servers are separate per Argent home, `ARGENT_HOME_DIR`
  (default `~/.argent`), and per install within a home.

Since 0.33 Argent also drives native macOS apps, on by default.

The tool-server event log (software-mansion/argent#367) keeps the same record
shape through 0.37.2; its files moved into the Argent home. Stim does not read
it, for `stim logs --source agent` or for hosted
archives:

- It is off by default. The `tool-server-event-log` flag turns it on only from
  `<argent-home>/flags.json` or the project's `.argent/flags.json`, read when the
  tool-server starts; no environment variable enables it, so Stim would have to
  write Argent's configuration. `ARGENT_EVENT_LOG` only moves the file from
  `<argent-home>/tool-server-events.jsonl`.
- The tool-server truncates the file each time it starts, so earlier actions
  are gone after a restart.
- Its `tool.invoked`, `tool.completed` and `tool.failed` records carry `time`,
  `toolId`, `toolInvocationId`, the tool's display message in `msg`, `durationMs`
  and, on failure, `failureSignal`, but no device, platform or caller. One
  tool-server serves every device and workspace that use its install and home,
  so a record cannot be attributed to a workspace's device or slot. Tool-servers
  that share a home also share the default file, and each truncates it when it
  starts.
- The record shape is not documented beyond "lifecycle events", and the file
  carries no schema version besides Bunyan's `v: 0`.

Argent's MCP server keeps a second record, the call log: `mcp-calls.log` in
the Argent home, or the file `ARGENT_MCP_LOG` names in the MCP server's
environment. It is on by default, readable only by its owner, and moves to
`mcp-calls.log.1` at 10 MiB. Each `tool_called` record carries `ts`, `name` and
the call's `args`, whose `udid` or `device_id` names the device for most
tools (a tool that picks a device itself names none); each
`tool_result` carries `ts`, `name`, `durationMs`, `isError` and the result or
error, but not the arguments. It records MCP calls only, not `argent run` or
SDK calls, and no record carries a session, process or call id, so a result
matches its call only heuristically, by tool name and start time.

An Argent driver needs a tool-server mode that serves one device and leaves
other simulators untouched, and preferably a daemon policy like
agent-device's. With that, the driver is a package beside agent-device's, plus
its name in the two registries and in `BUILTIN_AGENT_DRIVERS`.

## Decisions

- `hosting.agentDriver` stays a choice of first-party names, so validation,
  `stim settings` and the JSON Schema keep rejecting typos.
- The contract package depends on `@stim-cli/core` for the payload types, the
  loader and the host members' implementation. A driver package imports only
  its types, so it carries no engine code.
- stim-server and the CLI depend on every first-party driver package for now.
  The dynamic import keeps the door open for optional installs.
- A first publish of each new package needs npm to accept it from the release
  workflow before the first release that includes it.
