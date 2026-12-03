# @stim-cli/plugin-exact

A [Stim](https://github.com/appandflow/stim) project plugin for
[Exact](https://github.com/expo/exact) apps. Stim recognizes a folder that
holds `exact.mjs` next to `app.json`, and `stim ios` runs Exact's own build on
the workspace's simulator and launches the app without Metro.

Exact builds in the checkout's `target/` folder, so Stim keeps no artifact
cache for it, and a new worktree's first build compiles in full.

Install it once on each machine that runs Exact apps, including CI hosts and
build machines. `stim plugin add` installs the package into a folder Stim
owns and adds it to the machine setting `plugins`, keeping the entries
already there. If Stim is not installed globally, replace `stim` with
`npx stim`.

```bash
stim plugin add @stim-cli/plugin-exact
```

See [Exact apps](https://stim.appandflow.com/docs/commands#exact-apps) and
`stim guide lifecycle exact-ios`.
