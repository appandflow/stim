# LLP 0010: Hosted runtime ownership and connections

**Type:** Decision
**Status:** Active
**Systems:** Hosted devices, Server, Devices, Metro
**Author:** Codex
**Date:** 2026-11-12
**Related:** LLP 0007, LLP 0008, LLP 0009, LLP 0013

## Hosting does not transfer workspace ownership

`device-host` approval is separate from read, control and
build, and permits the client's native app code in its own hosted simulator, emulator or desktop app session (macOS, Windows or Linux).
A person on the worker approves it by running `stim setup` there with
the requesting machine's setup ticket: the key holding one ticket, once per
capability, until one expiry, with a per-grant Y/n confirmation (Enter approves) in a terminal (`--yes`
otherwise), or in Stim Desktop on the worker under the same rules, as [LLP 0009](./0009-build-offload.decision.md#worker-side-approval) describes. An SSH-driven run is not offered. Setup never changes TCC or
enables Funnel; the person approves normal macOS permission prompts.

A remote worker runs the device for the requesting workspace. Pairing Desktop or a phone with the worker is a separate way to view work that the worker itself owns. Keeping approval separate prevents device placement from granting ordinary read or control access. [Owning servers design](https://github.com/appandflow/stim/pull/4489), [Worker approval](https://github.com/appandflow/stim/pull/5120).

## Resume the recorded session

The server owns its opaque journal under `server/device-host-sessions/` and
app receipts under `device-host/sessions/<id>/apps/`; core owns the readers. A hosted native worker
uses a server-chosen private home under `device-host/sessions/` and the CLI's
existing created-device ledger, ownership checks and centralized teardown.
Parked hosted devices stay ledger-owned in their session home. The same client
can adopt a compatible device. A hosted reserve occurs before app selection,
so adoption removes every third-party app. iOS adoption also resets privacy
grants and the keychain. [Hosted parking and adoption](https://github.com/appandflow/stim/pull/2755).

Keep a child-aware ownership claim across native work and a claim for the
session lifetime. Server close leaves a ready iOS or Android session ready
and its device booted when no native work is in flight, and the next server
resumes it only after taking its exclusive claim (a live child keeps it held)
and the worker's `resume` verifies the exact ledger-owned, recorded, running
device; anything unproven takes the stop path, and desktop apps always do. Serialize hosted admission, including unresolved sessions;
ordinary local producers do not participate, so it is not a machine-wide hard
capacity guarantee. Reconnect to the recorded attempt/session after a lost
reply. Unknown creation, journal, owner or shutdown state refuses replacement;
never identify a device by name or guess an empty inventory. The host's
periodic sweep runs the stop path again for an `unknown` session it owns with
nothing in flight, up to five times; after that it releases the session claim
and keeps the device and the `unknown` entry for an explicit stop. Stop and
revocation touch only that client's recorded owned device.
The host's person lists and stops sessions through
`device-host.sessions` and `device-host.sessions.stop` on Desktop's Unix
socket connection; person-side stop uses the existing stop path.

Stopping a ready simulator at every server update interrupted the client’s Metro, agent and share connections. The persisted session and exclusive claim let the server resume the same device. Refusal on unknown ownership keeps two attempts from adopting or stopping one device. [Session resume](https://github.com/appandflow/stim/pull/4990), [Updates with live hosted sessions](https://github.com/appandflow/stim/pull/4992).

A macOS session creates no device; its first write is `hosted-device.json`. A
stop therefore ends one without a device in the journal when the file system
confirms that its home holds neither `hosted-device.json` nor
`created-devices.json`. The stop holds the session claim, which a live worker
would keep from it. Any other read error leaves the session `unknown`. An iOS
simulator exists before its record does, so an empty home proves nothing there
and an `unknown` iOS session stays `unknown`
([#7590](https://github.com/appandflow/stim/issues/7590)).

## The client opens every bridge

A session's Metro endpoint listens only on worker loopback. The worker never
connects to the client: each accepted connection rides one idle
`device-host.metro.link` connection the session's own client opened and
authenticated, and the client forwards it only to its verified loopback Metro.
Stop and revocation close the bridge, idle links and active streams. Keep the
recorded worker port on reconnect; refuse an occupied port. Reverse ports
(`stim ports reverse`, `device-host.reverse.set`) use the same transport and
rules for the workspace's own servers: one worker bridge per reversed client
port, listening only on worker loopback, never connecting to the client. A
simulator shares the host's loopback, so its bridge listens on the same port
number and an occupied port is refused; an emulator's bridge listens on a
loopback port of the host's choosing and the exact owned emulator's
`adb reverse` targets it. The client's Metro supervisor opens the links, each
registered for one port taken from the workspace's record; the host pairs a
link only with that port's bridge, and the client forwards it only to its own
loopback on that port, so the host cannot name a client port. The session record keeps the bridge ports for resume, and parking, stop and
revocation drop them. `device-host` approval is enough; it widens nothing else.

Hosted Metro and reverse ports must work from clients that cannot accept inbound connections, such as cloud sandboxes and clients reaching a shared Tailscale machine. Port registration also prevents the worker from requesting an arbitrary service on the client. [Client-opened Metro](https://github.com/appandflow/stim/pull/4451), [Hosted reverse ports](https://github.com/appandflow/stim/pull/5091).

## Verify install and launch

App transfer uses bounded digest chunks, including the manifest itself. A
client brotli-compresses each chunk for a host that lists `br` in
`hello.appChunkEncodings`, and sends plain bytes to any other host and where
content does not shrink. A compressed chunk is at most 32 KiB, as a plain one
is, and the host stops decompressing at 256 KiB. Sizes, offsets, digests,
resume and replay always count the app's own bytes, so either form can continue
or repeat the other. The
worker validates content, contained links, simulator platform, architecture
and minimum OS before installing on the exact ledger-owned device. Hold the
session's child claim across installation and launch, and reconcile a repeated
app attempt without launching it again. Development launch remains unverified
until the client's Metro bridge provides bundle evidence; a release launch
needs positive native process evidence for true.

An interrupted upload or lost install reply must not admit a partial app or launch it twice. Launch evidence belongs to the exact session and app attempt. [Hosted native lifecycle](https://github.com/appandflow/stim/pull/3177).

Each upload sends whole changed files, and a Debug app's large dylibs change on
every build. Brotli is used, not zstd, because Node has zstd only from 22.15
and Stim supports 22.12 (#7614).

## Capture and input stay with the session

Hosted view and input require a ready session and its held claim. Re-prove the
exact ledger-owned iOS simulator, Android emulator or macOS app before granting
access. Track the capture helper as a child of the session claim. Give native
posture input its own core child-aware claim
and refuse restarted ownership or native work while that input is live or
unresolved. Close capture and control before installation or
native teardown. Wait for native input still running after disconnect or
takeover, including termination of timed-out children. Revocation and server close end known transports even when
the journal cannot be read or written; retain unresolved native claims.
The host follows a session's agent-device records and sends the agent's
actions as presence (`device-host.presence.subscribe`) only to the client that
owns the session; the client keeps only agent participants from it.
Hosting approval never widens ordinary workspace read or phone control.

An old capture helper or input child can outlive a connection. Holding the same device’s claims across capture, installation and teardown prevents it from acting on a replacement. [iOS control](https://github.com/appandflow/stim/pull/2359), [Android control](https://github.com/appandflow/stim/pull/2721), [macOS control](https://github.com/appandflow/stim/pull/2485), [Recorder cleanup](https://github.com/appandflow/stim/pull/5031).

## CLI viewer commands

Maintainer decision: "Ok lets add stim device commands", 2026-12-12 ([#7326](https://github.com/appandflow/stim/issues/7326)).

The CLI uses the local stimd socket for `stim device screenshot`, `click`,
`type`, `key` and `scroll`. The server resolves the workspace and slot, then
uses the existing viewer or relays to the recorded host with device-host
approval. The command cannot name a host, process or window. A screenshot
needs only a frame subscription. Input takes control without takeover and
ends it on the same connection. Pointer coordinates use the current JPEG's
dimensions so the host can scale its stream independently of the window.

The CLI waits for the first frame and keeps the subscription until control
ends. A hosted helper stops as soon as its last listener leaves. Input waits
for helper dispatch confirmation so shutdown cannot cancel queued events.
The control reply advertises secondary
mouse buttons so an older host cannot turn a right click into a left click.

## Mirror hosted agent commands over RPC

Maintainer decision: "Like not using agent-device proxy anymore" and "Retire it completely — remove agent-device proxy, device-host.agent.link, agent-relay, and remoteConfig files; EAS Simulator keeps its own remote-config", 2026-12-12 ([#7235](https://github.com/appandflow/stim/issues/7235)).

Maintainer decision: "stop keeping an allow list for hosted simulators and emulators, and block only what is known to be harmful", 2026-11-24 ([#6221](https://github.com/appandflow/stim/issues/6221)).

Implementation choices for [#7235](https://github.com/appandflow/stim/issues/7235):

- `stim agent-device` drives iOS, Android, and macOS apps (both local via `AGENT_DEVICE_MACOS_APP_BACKEND=native` and hosted over `device-host.agent.exec`).
- `stim argent` drives local and hosted iOS and Android devices over `device-host.agent.exec`, and refuses hosted macOS until Argent's macOS helper aligns with Stim's supervisor.
- `hosting.agentDriver` accepts `none`, `auto`, `agent-device`, or `argent` while keeping `default: 'none'` and `gate: true`: `auto` permits any installed built-in driver, an explicit driver permits only that driver, and `none` disables hosted agent control.

Hosted agent control runs over the existing authenticated `device-host` RPC
connection (`device-host.agent.exec`) on both Tailscale and `local:` LAN
machines. No HTTP reverse proxy, loopback relay, or `remoteConfig` file is
created for Stim-hosted sessions, and the client machine does not need
`agent-device` or `argent` installed locally. The worker re-proves the
authenticated client owns the ready session and its ledger-owned device, checks
`hosting.agentDriver` (`none`, `auto`, `agent-device`, or `argent`), validates
and pins the command with the shared planner (`@stim-cli/agent-driver-agent-device/plan`
or `@stim-cli/agent-driver-argent/plan`), runs the driver locally on the host
in a session-private state directory, transfers bounded screenshot/recording
artifacts back over RPC and deletes the temporary host files, updates hosted
presence, and kills child process groups on disconnect, timeout, or session
stop.

Connected machines are trusted; the guard protects the host, other sessions and
Stim's records from an agent's honest mistake. Refused commands name known
harmful operations. Host paths, launch inputs, and foreign device selectors are
refused; known output-path commands (`screenshot`, `record start`/`stop`,
`screen-recording-start`/`stop`) rewrite to a session-private temporary folder,
stream-hash the artifact, and transfer it in bounded chunks (`device-host.agent.artifact.chunk`)
before deleting the host copy on client acknowledgment (`device-host.agent.artifact.ack`) or
session teardown. Positional guards constrain app ids, remote
artifacts, inline push JSON, perf to frames and memory sample (its other forms
take host paths as positionals) and session artifacts. Command names are
matched trimmed and lowercased, as agent-device runs batch steps. For iOS and
Android, the `agent-device` daemon policy pins the device and denies shutdown
without a commands field; `argent` pins `ARGENT_UDID`, `ARGENT_ALLOWED_DEVICES`,
`ARGENT_SIMULATOR_WATCH_UDIDS` (iOS), and loopback ADB env (Android), and
refuses remote tool-server links on the host. Hosted macOS `agent-device` runs
with `AGENT_DEVICE_MACOS_APP_BACKEND=native`, keeps its command allow list, and
scopes `open`/`close` strictly to the session's isolated `bundleId`. It refuses
`--relaunch` (#7631): LaunchServices starts the new process without the
session's home folder and launch arguments, so a test build would use the
hosting user's own data. `open` after `close` is refused because the app is not
running. Only `stim macos --remote` starts the app, and it reports success only
after LaunchServices lists the app, so an `open` right after it cannot start a
second copy (#7632). An app that is not listed in time is stopped. A hosted
macOS batch cannot open, launch or relaunch the app: a batch step cannot carry
`--surface app`, and the agent feed binds a macOS session to its app only from
an `open` event with surface `app`. Hosted `argent` on macOS is refused.

## A locked Mac takes no macOS app

Implementation choices for [#7707](https://github.com/appandflow/stim/issues/7707):

A Mac whose screen is locked, or that has no active display, cannot show a macOS
app or answer screenshots and input for it. The server reports `screenLocked`
and `hasDisplay`; placement skips such a Mac, and a launch that names it refuses
before building. Only macOS apps are held back: simulators and emulators do not
need the host's screen. The block outranks a full or loaded host: a free slot
does not make that Mac usable, so `remote-only` does not wait for it. An absent or
null value keeps the Mac eligible, so a client still uses an older stim-server
and a Mac that could not answer in time.

The lock state is the login session's `CGSSessionScreenIsLocked`. The IOKit
root's `IOConsoleLocked` stays `No` on a macOS 27 Mac whose lock screen is up.

The screen state and the setup report travel in the authenticated `hello` of a
`device-host` client only. `/health` answers a remote peer with the version alone
(LLP 0008). On loopback, the screen state joins `/health.host` only when the
server runs under Stim Host, because Stim Desktop decodes that object only with
its grants; the setup report is `/health.deviceHost`, sent while this Mac hosts
for an approved client. Probes are cached and a reply waits one second at most
for them.

Stim warns about the settings that lock the screen or sleep the display and
prints the commands that turn them off. It never runs them: an unlocked Mac is a
security choice for its owner, so the text tells an agent to pass it on.

The setup report also names a stale LaunchAgent, and an agent-device that hosted
commands cannot use while `hosting.agentDriver` allows it. The server starts
agent-device's JavaScript entry with its own Node, so a service `PATH` without
`node` is reported only when the installed command cannot start because of it.

## Code

- [Screen and setup probes](../packages/server/src/device-host-state.ts), [their parsing and warnings](../packages/core/state/device-host-readiness.ts), and [placement](../packages/stim-cli/src/device-host/placement.ts).
- [Session admission, resume and teardown](../packages/server/src/device-host.ts), [hosted agent executor](../packages/server/src/agent-driver.ts), [capture and input](../packages/server/src/hosted-view.ts).
- [Bridge RPCs](../packages/server/src/handlers/device-host.ts), [Metro forwarding](../packages/stim-cli/src/device-host/metro-request.ts), [hosted agent RPC client](../packages/stim-cli/src/device-host/hosted-agent.ts), and [native worker](../packages/stim-cli/src/device-host/worker.ts).
