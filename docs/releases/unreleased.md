# Unreleased

## Fixed

- A link inside a project plugin's `gitVisible` cache input is hashed with the same git filter as the rest of the input: at its target only the files git lists count, so a build output git ignores there no longer changes the key. A target outside the repository is still hashed whole. The plugin key tags move to `stim-plugin-cache-v2` on iOS and `stim-plugin-cache-v3` on Android, so each plugin app builds once more. [#6933](https://github.com/appandflow/stim/issues/6933)
