# LLP 0008: Machine authentication and pairing

**Type:** Decision
**Status:** Active
**Systems:** Server, Transport, Desktop
**Author:** Codex
**Date:** 2026-11-12
**Related:** LLP 0009, LLP 0010, LLP 0012

## Authenticate the key

Every network machine-RPC connection to stim-server, including loopback TCP,
runs protocol 2's Noise handshake (`@stim-cli/core/noise-session`) before any RPC,
as [the authentication design](../docs/specs/2026-10-13-pluggable-transports-design.md#authentication)
specifies. The separate HTTP `/health` endpoint reports service readiness.
Capabilities come only from approved records for the proved client key. The
network address, `tailscale whois` and `X-Forwarded-For` label records and key
rate limits.

The same identity and grant must survive a transport change. Binding authority to a tailnet address would make the private LAN transport depend on Tailscale and would conflate a network observation with proof of the client key. [Protocol 2](https://github.com/appandflow/stim/pull/3741), [Private LAN transport](https://github.com/appandflow/stim/pull/4458).

## Pairing and setup secrets

Pairing tokens and setup tickets
are 32 random bytes; the server keeps only their derived `psk` and `lookup` in
`server/secrets.json` and never writes them to setup journals, which are named
by the derived `journal`.

The derived records let the server find a pending handshake and verify it without storing the value a person can spend to pair or approve access. [Protocol 2](https://github.com/appandflow/stim/pull/3741).

## Desktop proves local authority

Clients of this machine's own user use the Unix
socket, never a TCP connection. A Stim Desktop paired with another machine's
server is an ordinary paired device there. The Desktop-only methods work only
on a connection through stimd's CLI socket that proved the key stimd writes to
`run/desktop.key` (0600) when it starts; the key never crosses the socket and
never appears in arguments, environment or output.

The OS-owned socket establishes the local user. The separate bootstrap proof reserves privileged Desktop actions for the matching-home client, even when another local process can open that socket. [Single engine per home](https://github.com/appandflow/stim/pull/5380).

## A paired device renames only itself

A paired device with read access may rename its own record through
`device.rename`, using the id from its own `hello.device.id`. It cannot rename
another record or change its capabilities. The name follows the
`stim-server devices rename` rule. Each rename and each refusal is written to
the action log.

> Maintainer decision, Nov 13: allow a paired phone with view access to rename only its own display name on that machine. Validate the name and audit the change. Access permissions remain separate.

[Issue 5035](https://github.com/appandflow/stim/issues/5035).

## Settings approval writes machine settings

`settings` is a machine capability beside build, device-host and test. A
person on the machine approves it with `stim setup --settings` and the
requesting machine's setup ticket; Stim Desktop's in-app approval does not
offer it. The approved key connects with `access: 'settings'` and may send
only `settings.write`, which `stim settings set --remote` and `unset --remote`
use. A paired device with control may send it too, with no separate grant.
Build, device-host and test
approvals of the same key do not cover it. A settings approval reads nothing:
its reply carries only the machine layer it wrote.

`settings.write` writes the machine layer through the same registry path as
`stim settings set --scope machine`. It refuses with `STIM_SETTING_NOT_REMOTE`
a key that is not a machine setting, a sensitive key, and a gate key: one the
registry marks `gate` because it decides what other machines may do on this
one, such as `server.acceptClientBuilds`, `share.exposure`, `remote.machines`
and `server.workerRoot`, or names code or folders Stim runs, writes or cleans,
such as `plugins`, `caches.buildCache`, `maintenance.managedFolders`,
`maintenance.autoDiscover` and `optimizations.android.casToolchain`. Each write and each
refusal is written to the action log with the key and the requester, never the
value. A stim-server that predates settings approval refuses the access or the
method, and the requester asks for a Stim update there instead of falling back
to ssh.

A settings approval, and a paired device with control, is full trust in
the other machine: it may change cleanup, retention, recording, disk
thresholds and engine updates there, including values that make Stim delete
archives, recordings or worktrees sooner. Only approvals, pairing, exposure,
code that runs there and the folders Stim runs or cleans stay with a person
on that machine, so a settings key cannot widen its own access or point
deletion at another folder.

> Maintainer decision, Dec 6: "What if we make it a new permission instead"

> Maintainer decision, 2026-12-06, on whether Desktop and phone pairings that hold control also write the allowed settings keys with no separate grant: "Ok for control"

> Maintainer decision, 2026-12-07, on which keys stay refused: "again, we trust machines so I think it is ok, lets just block stuff related to pairing and very critical settings"

[Issue 6246](https://github.com/appandflow/stim/issues/6246).

## Code

- [Settings writes](../packages/server/src/handlers/settings.ts), [network admission](../packages/server/src/server.ts), [Desktop proof](../packages/server/src/desktop-bootstrap.ts), and [device and machine records](../packages/server/src/registry.ts).
