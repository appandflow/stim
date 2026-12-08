# LLP 0034: The current workspace in stim status

**Type:** Decision
**Status:** Active
**Systems:** Engine, Stimd
**Author:** Claude
**Date:** 2026-12-08

[#7079](https://github.com/appandflow/stim/issues/7079) asked for a way to
see only the current workspace in `stim status`. The maintainer chose to mark
it in the JSON and add a flag:
Maintainer decision: "Can we add current in json and also a --current flag", 2026-12-08
([comment](https://github.com/appandflow/stim/issues/7079#issuecomment-7524040517)).

## Status marks the current workspace and `--current` keeps only it

The current workspace is the registered workspace the working directory
belongs to, the one the human view marks with `*`. `stim status --json` sets
`current: true` on its entry in `environments` and leaves the field out on
the others. Plain `stim status` still lists every workspace, so the machine
view does not change for people and tools that read it.

`stim status --current` shows that workspace only, in the human view, in
`--json` and in `--watch`. It keeps every machine-wide section (the daemon,
capacity and load, maintenance, machine usage, leases, pools, disk, Apple
services and the archive totals), because an agent checking its own app still
needs to know whether the machine is loaded. It leaves out the other per-workspace lists: `environments` holds the one entry,
`archived` is left out and `unprovisionedWorktrees` is empty. On a shared
machine those lists made the payload 64 KB and more, most of it other agents'
workspaces and archives.

Outside a registered workspace, including an app no `stim start`, `ios` or
`android` has run in yet, `--current` refuses with `STIM_NO_PROJECT` rather
than printing an empty list, so an agent does not read "nothing is running"
as a fact about its app. The `status --json` answer stimd serves from its
snapshot is narrowed the same way; when it marks no workspace current, the CLI
answers instead, so the refusal and a workspace registered since the snapshot
both come from one place. `--watch --current` checks once, at start; a
workspace removed while it watches leaves an empty view.

The maintainer decided the field and the flag. Which lists `--current` leaves
out, and the refusal outside a workspace, are the implementer's choices.

## Code

- [`currentOnly`](../packages/stim-cli/src/status-current.ts).
- [The `status` command](../packages/stim-cli/src/commands/status.ts).
- [The stimd status shortcut](../packages/stim-cli/src/cli/status-entry.ts).
