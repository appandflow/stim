# Unreleased

## Fixed

- A link inside a project plugin's `gitVisible` cache input is hashed with the same git filter as the rest of the input: at a target where git lists files only those count, so a build output git ignores there no longer changes the key. A target where git lists nothing, such as an ignored folder or one outside the repository, is still hashed whole. The plugin key tags move to `stim-plugin-cache-v2` on iOS and `stim-plugin-cache-v3` on Android, so each plugin app builds once more. [#6933](https://github.com/appandflow/stim/issues/6933)
