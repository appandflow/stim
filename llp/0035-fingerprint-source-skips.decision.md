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

## Dotenv files and resolved config

[Discussion on #7287](https://github.com/appandflow/stim/issues/7287#issuecomment-8020940111), 2026-12-24.

Maintainer decision: "i don't really like that a file in fingerprint ignore is still considered"

Maintainer prompt: "I wonder if we should just do same as expo here?"
The coordinator chose to follow Expo for the default.

Maintainer decision: "Sounds good for exception, should plain rn apps also do that to be safe?"

The coordinator chose a script scan after the maintainer asked "Would it be slow to check if any envs are used anywhere in the native projects?"
The existing scan uses tracked native scripts or the prebuild template and
linked packages. In both Expo and plain React Native apps, a dotenv reference
such as those in `react-native-config` adds root `.env` and `.env.*` files
except templates, `.env.keys`, `.env.vault` and `.env.sentry-build-plugin`.
An explicit `ENVFILE` always selects its file.
Declare indirect reads and dynamic paths in `cache.fingerprintInputs` or
`extraSources`.

The coordinator chose to key the effective dotenv values that config, plugins
or autolinking read. A plugin may capture a value before registering a mod
without putting it in the resolved config. Reads only inside a mod callback
still need explicit inputs. Expo's own file reads and shell probes add no
rows. Each evaluator records a hash of the expanded value and the file that
supplied it when known. A value with no known source still counts.
An ignored `.env.local` overriding `.env` therefore contributes
neither a file row nor a value hash. Shell overrides, direct reads of files
outside `.fingerprintignore` and both resolved configs still count.
The index checks files and probes before reusing the hashes. Workers receive
files needed for evaluation and bundling. They also replay the client's
shell values and absences for dotenv probes so expansion agrees.
Debug and Release follow the same rule.
[Release hits replace the bundle](./0014-native-builds.decision.md#release-cache-hits-use-current-javascript).

## Configurable environment filtering

[Issue #7734](https://github.com/appandflow/stim/issues/7734), 2027-01-01.

Maintainer decision: "Can we void ignoring these very specific env vars I dont want project specific stuff like t3code in stim. Other options to auto detect or via config?" / "Good for stim PR go with that", 2027-01-01.

Rather than adding tool- or project-specific variable names to Stim's built-in
`VOLATILE` list, Stim exposes two settings accepting exact names or `*` globs:
`cache.fingerprintEnv` (project-scoped allowlist of keyable env vars passed to
fingerprinting and native builds) and `cache.ignoreEnv` (machine- or
project-scoped ignorelist that takes precedence over `cache.fingerprintEnv`).
Filtered variables are withheld from both fingerprinting and local or offloaded
native builds (`expo prebuild`, `pod install`, `xcodebuild`, `gradle`), as well
as release cache-hit bundle swaps (`swapJsBundle`, `swapApkBundle`), so local
builds, cache hits, fingerprints, and worker replay see the same project
environment. Offloaded workers always remove worker-local keyable non-session
variables not supplied by the client, even when `env:*` is absent, so ignored
variables cannot reappear during replay. Non-keyable machine locations, session
variables, pinned variables, Stim machine variables, and private Stim credentials
are never stripped so tool execution and the private-credential refusal remain
intact. When `env:*` misses
or an outside-path env var blocks offload, diagnostics name the enumerating
files and blocking variables and point to both settings.

## Code

- [Reading and applying `sourceSkips`](../packages/stim-cli/src/fingerprint/source-skips.ts).
- [The config rows](../packages/stim-cli/src/fingerprint/evaluate.ts).
- [Environment filtering](../packages/stim-cli/src/fingerprint/env.ts).
