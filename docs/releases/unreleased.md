# Unreleased

## Added

- Stim ships the Godot project plugin, which recognises a folder holding `project.godot` and builds it for Android with `godot --headless --export-debug Android`. It is off until the machine setting `plugins` names it by its package name, `@stim-cli/plugin-godot`, or its short name: `stim settings set plugins '["godot"]' --scope machine`. An entry of `plugins` is now a plugin shipped with Stim, in either form, or an absolute directory; a name Stim does not ship is written with a warning and reported as rejected by `stim plugin list` and `stim doctor`, which name the plugins Stim ships. [#6663](https://github.com/appandflow/stim/issues/6663)

## Changed

- **Stim no longer updates the engine or Stim Host by itself unless you turn it on.** `engine.autoUpdate` now defaults to `off`. Until now the default, `auto`, moved an engine that Stim Desktop installed or a service runs to the newest release on its channel (once a day, when Desktop connected, when a phone needed a newer engine, during a crash hold), and stimd replaced an older Stim Host in `~/Applications` at each start. With the new default, `stim guide` names a newer stim with `stim engine update` and names an older Stim Host with the command that installs it, and `stim engine status` shows the same. To get the earlier behavior back, run `stim settings set engine.autoUpdate auto --scope machine`, or `on` to update every engine. A machine that already set `on`, `auto` or `off` keeps it. Stim Desktop still moves an engine that is older than it needs. [#6681](https://github.com/appandflow/stim/issues/6681)
- **Automatic engine updates stay within the engine's major.** When the channel's newest release is a new major, stimd moves to the newest release of the current major instead, and `stim engine status` names the new major. `stim engine update` still moves to it when you run it. [#6681](https://github.com/appandflow/stim/issues/6681)
