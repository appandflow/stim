# Unreleased

## Added

- Stim ships the Godot project plugin, which recognises a folder holding `project.godot` and builds it for Android with `godot --headless --export-debug Android`. It is off until the machine setting `plugins` names it by its package name, `@stim-cli/plugin-godot`, or its short name: `stim settings set plugins '["godot"]' --scope machine`. An entry of `plugins` is now a plugin shipped with Stim, in either form, or an absolute directory; a name Stim does not ship is written with a warning and reported as rejected by `stim plugin list` and `stim doctor`, which name the plugins Stim ships. [#6663](https://github.com/appandflow/stim/issues/6663)

## Changed

- A linked worktree Stim discovered rather than created is removed by the registered-worktree rules: finished and clean, with no process running from it, no agent session in it and no tracked file hidden from `git status`. Removal no longer walks its files for recent writes, git-ignored ones included, and no longer keeps a worktree inside a dot-folder of its repository, such as `.claude/worktrees`, as another tool's. A dirty discovered worktree is still kept and never archived. [#6683](https://github.com/appandflow/stim/issues/6683)
- What the weekly home-folder scan finds, and the linked worktrees in other tools' folders such as `~/.codex/worktrees`, are report-only at every `maintenance.autoDiscover` setting: maintenance and `stim gc` no longer reduce their build outputs or dependencies unless another route, such as `maintenance.managedFolders`, reaches them, and `stim doctor` lists the scan's finds with the command that adds their folder to `maintenance.managedFolders`. `maintenance.autoDiscover` now covers only the folders next to registered checkouts and the linked worktrees of known repositories. In the `stim doctor --json` `discovery` field, the group kind `reduce-only` is now `scan`. [#6684](https://github.com/appandflow/stim/issues/6684)
