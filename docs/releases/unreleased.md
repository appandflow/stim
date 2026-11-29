# Unreleased

## Added

- Stim ships the Godot project plugin, which recognises a folder holding `project.godot` and builds it for Android with `godot --headless --export-debug Android`. It is off until the machine setting `plugins` names it by its package name, `@stim-cli/plugin-godot`, or its short name: `stim settings set plugins '["godot"]' --scope machine`. An entry of `plugins` is now a plugin shipped with Stim, in either form, or an absolute directory; a name Stim does not ship is written with a warning and reported as rejected by `stim plugin list` and `stim doctor`, which name the plugins Stim ships. [#6663](https://github.com/appandflow/stim/issues/6663)
- A project plugin can build and run an iOS app through `stim ios`. A manifest that declares `stimPlugin.kinds.project` 2 may name a `module`, a file inside the plugin directory, and `targets.ios`. Stim imports that module only for an iOS run, plan, build or doctor in a root the plugin's markers select, never to detect a project, list platforms or refuse, and never in a folder a bundled integration recognises as an app, where `stim ios` for the plugin refuses with `STIM_NO_PROJECT` naming that project type. The module exports `createProjectPlugin(host)`, which gets an `exec` that runs programs in the project root, and returns plain functions; Stim keeps the simulator, the build's process, the launch and the logs. A module that is missing, leaves the plugin directory, throws or returns the wrong shape refuses the operation with `STIM_NO_PROJECT`, naming the plugin and the reason. `stim/plugin` exports `ProjectPluginModule`, `ProjectPluginHost`, `ProjectPluginIos` and their types. [#6680](https://github.com/appandflow/stim/issues/6680)

## Removed (breaking)

- project 2: `PROJECT_API_VERSION` is 2. This Stim reads a `kinds.project` 1 manifest exactly as before; an older Stim refuses a `kinds.project` 2 manifest and asks for `stim engine update`. [#6680](https://github.com/appandflow/stim/issues/6680)
