# Unreleased

## Added

- Stim ships the Godot project plugin, which recognises a folder holding `project.godot` and builds it for Android with `godot --headless --export-debug Android`. It is off until the machine setting `plugins` names it by its package name, `@stim-cli/plugin-godot`, or its short name: `stim settings set plugins '["godot"]' --scope machine`. An entry of `plugins` is now a plugin shipped with Stim, in either form, or an absolute directory; a name Stim does not ship is written with a warning and reported as rejected by `stim plugin list` and `stim doctor`, which name the plugins Stim ships. [#6663](https://github.com/appandflow/stim/issues/6663)

## Changed

- A linked worktree Stim discovered rather than created is removed by the registered-worktree rules: finished and clean, with no process running from it, no agent session in it and no tracked file hidden from `git status`. Removal no longer walks its files for recent writes, git-ignored ones included, and no longer keeps a worktree inside a dot-folder of its repository, such as `.claude/worktrees`, as another tool's. A dirty discovered worktree is still kept and never archived. [#6683](https://github.com/appandflow/stim/issues/6683)
