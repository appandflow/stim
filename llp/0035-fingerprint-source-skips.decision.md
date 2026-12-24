# LLP 0035: `sourceSkips` in the fingerprint

**Type:** Decision
**Status:** Active
**Systems:** Fingerprint, Builds
**Author:** Claude
**Date:** 2026-12-08
**Related:** LLP 0031

[#7150](https://github.com/appandflow/stim/issues/7150) records the
maintainer's choice to honour `sourceSkips` from `fingerprint.config.js`:
Maintainer decision: "lets do it", 2026-12-08.

## sourceSkips apply to the config rows

Stim reads `sourceSkips` from `fingerprint.config.js` the way
`@expo/fingerprint` does: a bitmask number, or an array of `SourceSkips` names
in which unknown names and non-string entries are ignored. Any other value
leaves the project without a key. The flags change only the bytes of the
`config`, `config@embed` and `runtimeVersion` rows; they never change which rows
exist, which files are inputs or sent to a build machine, or the config any
other part of Stim reads. The `ExpoConfig*` flags remove the same parts of the
evaluated app config that `@expo/fingerprint`'s `normalizeExpoConfig` removes
before Stim hashes it into the `config` and `config@embed` rows:
`ExpoConfigExtraSection` drops `extra`, `ExpoConfigNames` blanks `name`, and so
on. `ExpoConfigAll` hashes both rows as an empty config. Under
`ExpoConfigRuntimeVersionIfString`, a string `runtimeVersion` for the platform,
and under `ExpoConfigAll` any runtime version, hashes into the
`runtimeVersion` row as no runtime version does. After `expo prebuild` adds a
bundle identifier or package, Stim removes the added value from the new config,
applies the skips to both configs, and accepts the change when they match.

Files the config names stay inputs, and are still sent to a build machine,
whatever the flags say. That is stricter than `@expo/fingerprint`, which drops
the files of a skipped section (`ExpoConfigAssets` icons, everything under
`ExpoConfigAll`): an edit to such a file still misses the cache, and a build
machine still gets a gitignored file such as `google-services.json`.

An app config that writes a build time or commit into `extra` gave a new key on
every evaluation, so the app never hit the cache, and the project's
`sourceSkips` already says the section does not change the native build.
Expo's own fingerprint and EAS honour it, so the project states this once for
every tool.

The other flags name sources Stim has no row for (`eas.json`, `.easignore`,
`.gitignore`, the `package.json` scripts section, autolinking paths, which
Stim already writes in a form independent of the checkout path), so they change
nothing. Two rows stay whatever the flags say: the version fields, which Stim
leaves out of every key, and the `package.json#install-scripts` row of
[LLP 0031](./0031-fingerprint-install-scripts.decision.md), which
`PackageJsonScriptsAll` does not remove. The files and environment the config
evaluation reads stay in the key; a skip removes values from the evaluated
config, not the code that computes them.

A skipped section can still reach the app: `expo-constants` embeds the config,
`extra` included, so a cached build carries the `extra` of the build that
filled the cache. Likewise, under `ExpoConfigRuntimeVersionIfString` a cached
build carries the runtime version of the build that filled the cache, which a
release build with `expo-updates` uses to ask for updates. A project that skips
a section accepts that, as it does with `@expo/fingerprint`.

## Ignored dotenv files in generated debug builds

[Issue #7287](https://github.com/appandflow/stim/issues/7287) describes a
worktree URL changing the native key. Stim can omit a default dotenv file row
when the project excludes that path in `.fingerprintignore`, the native tree
is generated, the embed mode is development and `EXPO_NO_DOTENV=1`. Linked
`react-native-config` or an opaque evaluator call keeps all candidate rows.
Traced reads still count and the local index still checks every candidate.

Expo probes each parsed name for a shell override. The trace records the
inherited value, so the file bytes cover values loaded from disk, including
expansion. While the loader runs, Stim keeps both. Turning the loader off
alone says nothing about a Gradle script or Xcode phase opening the file.
The ignore entry declares that no such phase needs it. A project that makes
that declaration incorrectly can reuse a stale build or omit a gitignored
file from a build worker.

Production builds also include the production dotenv candidates and exported
`EXPO_PUBLIC_*` values because Metro can inline them without any config read.

## Code

- [Reading and applying `sourceSkips`](../packages/stim-cli/src/fingerprint/source-skips.ts).
- [The config rows](../packages/stim-cli/src/fingerprint/evaluate.ts).
