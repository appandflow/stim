# @stim-cli/plugin-godot

A [Stim](https://github.com/appandflow/stim) project plugin for
[Godot](https://godotengine.org) projects. Stim recognizes a folder that holds
`project.godot`, and `stim android` exports the project with Godot's own
`--export-debug` or `--export-release` command and runs it on the workspace's
emulator, and `stim macos` exports it with `--export-debug macOS` and runs it
on this Mac, with `user://` saves kept apart for each worktree on Godot 4.6
or later (earlier versions share one `user://` across worktrees). The plugin
has no iOS target.

The package holds only a manifest: the `stimPlugin` block of its
`package.json`. Stim reads it as data and runs no code from it.

Stim ships this plugin and keeps it off until you name it once per machine
in the `plugins` setting. The command below replaces the whole list, so add
`godot` to it instead if `plugins` already names others, such as `exact`.
If Stim is not installed globally, replace `stim` with `npx stim`.

```bash
stim settings set plugins '["godot"]' --scope machine
```

With App Sandbox off, Godot's macOS export deletes the file that
`codesign/entitlements/custom_file` names when that is an absolute path, as
the editor's file picker writes it, after every export from Stim or the
editor ([Godot 4.7.2 cleanup](https://github.com/godotengine/godot/blob/ed1daf0bf001b61586d9930840f2f1394092c079/platform/macos/export/export_plugin.cpp#L2440-L2442)).
Set it to a `res://` path instead.

What the project and the machine need, and the known limits, are in
[The Godot plugin](https://stim.appandflow.com/docs/programmatic-api#the-godot-plugin).
