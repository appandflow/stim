# @stim-cli/plugin-godot

A [Stim](https://github.com/appandflow/stim) project plugin for
[Godot](https://godotengine.org) projects. Stim recognizes a folder that holds
`project.godot`, and `stim android` exports the project with Godot's own
`--export-debug` or `--export-release` command and runs it on the workspace's
emulator, and `stim macos` exports it with `--export-debug macOS` and runs it
on this Mac, with `user://` saves kept apart for each worktree on Godot 4.6
or later (earlier versions share one `user://` across worktrees). With
`--remote <mac>` it runs on another approved Mac instead, where saves last
only until `stim stop`. The plugin has no iOS target.

Stim reads the `stimPlugin` block of its `package.json` as data. The
package's module, `dist/godot-plugin.mjs`, runs for `stim doctor` in a Godot
project: it reports a missing `godot` or one that is not Godot 4, missing
export templates of that version, a missing or misnamed `Android` or `macOS`
export preset, and the Android frame pacing setting that leaves Stim's
emulator on a black screen with Godot 4.4 to 4.7. It also runs when
Stim's cleanup reaches the `.godot` folder the manifest declares: it removes
only what Godot rebuilds (`imported/`, `exported/`, `shader_cache/`, `mono/`)
and keeps the rest, among it `export_credentials.cfg` and `editor/`. It keeps
`imported/` too when `project.godot` or an `override.cfg` beside it mentions
`reimport_missing_imported_files` or cannot be read, since with that setting
off Godot does not rebuild a missing imported file.

Install it once on each machine that runs Godot projects, including CI
hosts. `stim plugin add` installs the package into a folder Stim owns and
adds it to the machine setting `plugins`, keeping the entries already there.
If Stim is not installed globally, replace `stim` with `npx stim`.

```bash
stim plugin add @stim-cli/plugin-godot
```

With App Sandbox off, Godot's macOS export deletes the file that
`codesign/entitlements/custom_file` names when that is an absolute path, as
the editor's file picker writes it, after every export from Stim or the
editor ([Godot 4.7.2 cleanup](https://github.com/godotengine/godot/blob/ed1daf0bf001b61586d9930840f2f1394092c079/platform/macos/export/export_plugin.cpp#L2440-L2442)).
Set it to a `res://` path instead.

What the project and the machine need, and the known limits, are in
[The Godot plugin](https://stim.appandflow.com/docs/programmatic-api#the-godot-plugin).

## Development

The module is TypeScript in `src/`, typed against `stim/plugin`.
`pnpm run build` in this folder, or the workspace's `pnpm run build`,
compiles it to `dist/godot-plugin.mjs`, the file the manifest's `module`
names and the package ships. Stim never loads the TypeScript source. The tests load `dist/`, so rebuild
after editing `src/`.
