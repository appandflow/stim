# @stim-cli/plugin-exact

A [Stim](https://github.com/appandflow/stim) project plugin for
[Exact](https://github.com/expo/exact) apps. Stim recognizes a folder that
holds `exact.mjs` next to `app.json`, and `stim ios` runs Exact's own build on
the workspace's simulator and launches the app without Metro.

Exact builds in the checkout's `target/` folder, so Stim keeps no artifact
cache for it, and a new worktree's first build compiles in full.

Stim ships this plugin and keeps it off until you name it once per machine
in the `plugins` setting. The command below replaces the whole list, so add
`exact` to it instead if `plugins` already names others, such as `godot`.
If Stim is not installed globally, replace `stim` with `npx stim`.

```bash
stim settings set plugins '["exact"]' --scope machine
```

See [Exact apps](https://stim.appandflow.com/docs/commands#exact-apps) and
`stim guide lifecycle exact-ios`.
