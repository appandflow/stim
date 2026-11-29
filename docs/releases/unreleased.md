# Unreleased

## Added

- Stim ships the Godot project plugin, which recognises a folder holding `project.godot` and builds it for Android with `godot --headless --export-debug Android`. It is off until the machine setting `plugins` names it by its package name, `@stim-cli/plugin-godot`, or its short name: `stim settings set plugins '["godot"]' --scope machine`. An entry of `plugins` is now a plugin shipped with Stim, in either form, or an absolute directory; a name Stim does not ship is written with a warning and reported as rejected by `stim plugin list` and `stim doctor`, which name the plugins Stim ships. [#6663](https://github.com/appandflow/stim/issues/6663)
- Project plugins can build and run an iOS app through `stim ios`. A `kinds.project` 2 manifest can declare `targets.ios` and a `module` inside the plugin directory. Stim uses a fresh worker only for selected iOS runs, plans, builds and doctor checks. Startup and each member call have separate 30-second limits. The worker isolates the module's lifetime and shares Stim's OS permissions. Stim drains outstanding `host.exec` calls at operation exit. Directly spawned children fall outside that cleanup. Unrelated commands, Android-only doctor and built-in project folders leave the module unloaded. The whole-folder exclusion includes Android-only projects and macOS Xcode containers. Version 1 and manifest-only Android targets keep their existing behavior. `stim/plugin` exports `ProjectPluginModule`, `ProjectPluginHost` and `ProjectPluginIos`. [#6680](https://github.com/appandflow/stim/issues/6680)

## Removed (breaking)

- project 2: `PROJECT_API_VERSION` is 2. This Stim reads a `kinds.project` 1 manifest exactly as before; an older Stim refuses a `kinds.project` 2 manifest and asks for `stim engine update`. [#6680](https://github.com/appandflow/stim/issues/6680)
