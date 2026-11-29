# LLP 0023: The public API of the stim package

**Type:** Decision
**Status:** Active
**Systems:** Repo, Engine, Transport
**Author:** Janic Duplessis / Claude
**Date:** 2026-11-12

This document follows the public API review in
[#5592](https://github.com/appandflow/stim/issues/5592#issuecomment-6836925220)
and the implementation in [#5613](https://github.com/appandflow/stim/pull/5613),
which includes #5628. The maintainer confirmed the 2.0 choices in
[#5685](https://github.com/appandflow/stim/issues/5685) and
[#5592](https://github.com/appandflow/stim/issues/5592#issuecomment-6864811267).
The other provisions record the review and the coordinator's implementation decisions.

## Public entries

These entries of the `stim` package are public:

- the package root `stim` (`createStim`, `StimError`, the `Stim*` types and
  `STIM_API_VERSION`);
- `stim/plugin`, for plugins;
- `stim/ci` and `stim/ci/artifacts`;
- `stim/cache-manifest`, which exports `register(entry)`, `unregister(dir)`
  and `CacheEntry`. Stim chooses the manifest path.

`stim/internal/*` exists because tsdown keeps `stim/` imports external
(`neverBundle`), so the bundled stim-server and CI runner import those entries
from the same package. They carry no compatibility. `stim/internal/api-self`
exports `createLocalStim`, so an editor's auto-import never offers a second
`createStim` that skips engine routing.

A doc comment that starts with `@internal` marks a declaration or member that
serves Stim Desktop or stim-server, such as `deviceTool()` or the `admission`
option; it may change in any release. So may every type that only such
members reach. `StimDeviceToolOptions`, `StimGcItem`, `StimGcItemOptions`,
`StimGcItemResult` and `StimMachineAccessOptions` have no named public export.
The public `before*` hooks remain available, and the run selectors `simulatorApp`
and `remote` remain optional strings.

## Routing between builds

`createStim` runs an operation in the machine engine's build by importing that
build's `dist/api.mjs` and calling `runOp`, so `runOp` stays exported from the
package root, marked `@internal`. The operation and option names `runOp`
receives (`EngineClient`, `EngineOptions`) keep the names they had when builds
started routing to each other, and the facade translates the public names
(`previewGarbage`, `buildCacheDir`, `waitSeconds`, `errorsOnly`) to them.
`RUN_OP_VERSION` is that wire's integer (RELEASE rule 3). A build that loads an
engine speaking another integer refuses with `STIM_ENGINE_UNAVAILABLE`, naming
`stim engine update`; an engine without the constant speaks 1.

## Renamed names

`StimOptions.buildCache` is `buildCacheDir`, because run and build options have
a `buildCache` boolean that turns the cache on or off. Run's `wait` is
`waitSeconds`, the name `start` already used, and both take a whole number
above 0. For iOS and Android runs, `waitSeconds: false` skips waiting for an
owned-device slot or a physical device lease, like `--no-wait`.
`diagnostics`' `errors` is `errorsOnly`, as `logs()` names it.
`stim/ci`'s `buildCache` is `buildCacheDir`.

`gc()` is `previewGarbage()`. The method always previewed, so RELEASE rule 5
("an unchanged meaning keeps its name") would keep it, but the API names its
methods after the commands they run: `collectGarbage()` runs `stim gc`, which
deletes since #5514. A method named `gc` that never deletes reads as that
command.

Until 2026-12-12 (`scripts/compat-budget.json` row C33), each old name refuses
with `STIM_BAD_ARG` and names the new one; passing old and new together
refuses too.

## Frozen and experimental plugin kinds

Only the `cache-provider` contract is stable in 2.x. The `transport` and
`agent-driver` kinds are experimental: they are built in only, their shapes
expose host internals (the claim protocol, Tailscale terms), and their
contracts and integers may change in a minor release. `stim/plugin` exports only
what a plugin implements or tests with, including `loadCacheProvider` and the
contract test kits. The export list drops `cacheProviderContractChecks`.
`CacheProviderModule.apiVersion` is required, and
`BuildCacheCapability.resolve` and `BuildCacheCapability.store` return promises.
The `@stim-cli/cache-s3` peer range tracks the published Stim version so the
`next` channel's 2.0 prereleases satisfy it.

The `project` kind is experimental as well, and it is the one experimental kind
that loads from outside the package. A project plugin is a directory whose
`package.json` declares `stimPlugin.kinds.project` and a `stimPlugin.project`
block (`ProjectPluginManifest`: `id`, `name`, `markers`, the optional
`targets`, and under `kinds.project` 2 the optional `module`). The block and,
under 2, the module interface (`ProjectPluginModule`) are the whole contract,
so the kind exposes no host internals, and its integer may change in a minor
release like the other two.

- Stim reads the manifest to detect a project, list its platforms and refuse
  an operation, and imports no module for any of them. Project detection is
  synchronous and runs in `status`, `stop`, `logs`, discovery and stimd; a
  `detect()` function would put plugin code in every one of them. A plugin's
  module is imported only for an iOS operation (`stim ios`, its `--plan`, a
  build, or a doctor that covers iOS, plain `stim doctor` included) on a root
  the registry selected that plugin for iOS, and only when no bundled
  integration recognises the folder as an application or cannot read it.
  In a folder a bundled integration recognises, even one where the plugin
  still serves iOS because the bundled integration does not, the iOS
  operation refuses with `STIM_NO_PROJECT`, naming the bundled project type,
  and a doctor reports a note; no plugin code runs there. A doctor for another
  platform, or one where a bundled integration won iOS, imports nothing.
  Commands that only read a project's type import nothing. Maintainer
  decision: "I think plugins can be code as long as we don't
  execute any code while running regular commands for projects of other
  types", 2026-11-28
  ([comment](https://github.com/appandflow/stim/issues/6599#issuecomment-7242137981)).
- Stim accepts `kinds.project` 1 and 2 and refuses any other integer with
  `stim engine update`. A 1 manifest reads as it always did: `android` is its
  only target. A 2 manifest may also declare `targets.ios`, an empty object,
  and must then name `module`, a relative path of plain segments; `module`
  without `targets.ios` rejects the manifest.
- The module is a file inside the plugin directory, both resolved through
  symbolic links, and Stim imports it by file URL from one function, guarded
  by a lint rule that rejects an import of a computed path anywhere else in
  the CLI. For a shipped plugin Stim checks that the manifest's package name
  is `@stim-cli/plugin-<name>` for the entry that named it, where it reads the
  manifest and again before the import. The module
  exports `createProjectPlugin(host)`, called once for each operation within
  30 seconds, with one host object: the project root, the operation's abort
  signal, and an `exec` that runs a program in the root with no shell through
  Stim's process runner. It returns `ios` (`ProjectPluginIos`), plain
  functions over plain data: the bundle id, a scheme and configuration
  check, whether the build needs a simulator of its own, the program and
  environment of the build, and the app and diagnostics read from its output.
  Stim keeps the simulator, the build's process, the launch, the cache
  decision and the logs, and runs the build through
  [LLP 0014](./0014-native-builds.decision.md#use-fixed-invocations). A
  module that is missing, resolves outside the directory, fails to import,
  lacks the export or a member, throws, or returns a value of the wrong shape
  refuses the operation with `STIM_NO_PROJECT`, naming the plugin and the
  reason; Stim never falls back to another integration. A plugin's iOS build
  is never cached or offloaded.
- The whole-folder rule above is the pull request's reading of that sentence,
  which the maintainer has not confirmed: the plugin's per-operation yield,
  which version 1 targets keep, would otherwise let a native Android or Swift
  package folder that holds a plugin's markers run its code.
- A load that is refused or runs out of time aborts the host's signal, which
  ends any program the module started through `exec`. A command that imported
  a plugin module exits once its result is written, so a timer or handle the
  module left open does not keep it running; stimd, which also imports a
  module for an operation it runs for Desktop or the phone, keeps such a
  handle until it exits. Module code runs in the process that imports it,
  with no isolation.
- Node cannot import a module twice in one process, so a process that
  imported a plugin's module refuses that plugin once a file of its directory
  changes, rather than run the old code. The check covers the files of the
  plugin directory by path, size and modification time, except
  `node_modules` and entries whose name starts with a dot: a change there,
  such as an updated dependency, is not detected. A command imports in a
  process of its own; stimd keeps the code it imported until it restarts, and
  no command restarts it. The build copies each shipped plugin's files, without
  `node_modules`, to `dist/plugins/<name>` and writes
  `dist/shipped-plugins-digest.mjs`, a digest of them, so that the build id,
  which hashes the top-level `*.mjs` of `dist`, changes with a shipped
  plugin, and a stimd or build job on another build never serves its code.
- Maintainer decision: "Accept all", 2026-11-28
  ([comment](https://github.com/appandflow/stim/issues/6599#issuecomment-7248276376)),
  which accepted D2 as shown: "The module returns plain data; Stim keeps the
  simulator, cache and launch code". The factory export and its name, the
  host object's members, the field names `module` and `targets.ios`, the
  `ProjectPluginIos` members, the 30-second limit, the refusal code, the
  whole-folder rule, the explicit exit of a command that imported a module,
  the stamp rule for a process that already imported a module, the digest file
  and `stim plugin test` checking the module's path without importing it are
  choices of the pull request that added them, not the maintainer's words.
- The machine setting `plugins` names the directories. A project setting, as
  `cache.provider` is, resolves from a project's `package.json`, which a
  repository of another framework does not have. An entry is an absolute
  directory or a plugin shipped with Stim, by package name or short name; any
  other package name is not accepted, because no install location for one is
  decided.
- A plugin shipped with Stim is a directory inside the published `stim`
  package, `dist/plugins/<name>`, that holds what a third-party plugin
  directory holds, its `package.json` manifest and any module, read by the
  same reader. Its source is the
  workspace package `packages/plugin-<name>`, which the build copies there.
  A shipped plugin's package name, `@stim-cli/plugin-<name>`, is its unique
  id, and `<name>` is its short form, derived from the package name and not
  from a folder; the build fails when a `plugin-<name>` folder holds another
  package name. `plugins` accepts both forms, and both name the same plugin,
  so a second entry for a plugin an earlier entry turned on is rejected.
  `stimPlugin.project.id` stays separate: it is the project type the plugin
  provides. The Godot plugin is the first, `@stim-cli/plugin-godot` or
  `godot`. A shipped plugin that is not named is off, so it reserves no id;
  one that is named takes its project id like any entry, in list order. A
  name the package does not ship is an entry `stim plugin list` reports as
  rejected. Third-party packages stay directory-only until an install
  location for them is decided.
  Maintainer decision: "Lets use our monorepo for opt in plugins godot and
  exact", 2026-11-28
  ([comment](https://github.com/appandflow/stim/issues/6599#issuecomment-7247760019)).
  Maintainer decision: "Accept all", 2026-11-28
  ([comment](https://github.com/appandflow/stim/issues/6599#issuecomment-7248276376)),
  which accepted D8 as shown: "Monorepo plugins ship inside the `stim`
  package, enabled by name".
  Maintainer decision: "Yes", 2026-11-29
  ([comment](https://github.com/appandflow/stim/issues/6663#issuecomment-7256147271)).
  It answered whether the package name is the plugin's unique id, `plugins`
  accepts `@stim-cli/plugin-godot` and `godot` is its short form derived by
  stripping `@stim-cli/plugin-` from the package name, `stimPlugin.project.id`
  stays separate, and third-party packages stay directory-only until an
  install location is decided. The directory layout, the handling of an
  unknown name, list order deciding the project id so that an earlier
  directory entry keeps it over the shipped plugin, the wording of the advice
  for a rejected name, `stim plugin list` printing an entry as the setting
  holds it, and never rewriting a stored entry to the other form are choices
  of the pull request that added them, not the maintainer's words.
- A match with no `targets` has no platform and answers every operation with
  a problem. A plugin cannot declare a bundled integration's id or one an
  earlier entry holds.
- `targets.android.build` declares the Android build: a `debug` argument list,
  an optional `release` one, and `"output": "apk"`. `stim android` runs the
  list in the project root with no shell
  ([LLP 0014](./0014-native-builds.decision.md#use-fixed-invocations)),
  installs the APK it wrote at `{output}` on the workspace's owned emulator
  and launches it as a native process. The executable is an absolute path or
  a bare name found on `PATH`, never a relative path, and on Windows a native
  `.exe`. `{root}` and `{output}`
  are whole arguments and the only placeholders. The build is never cached or
  offloaded, and a physical or hosted device refuses.
- A match that serves an operation yields it to a bundled integration that
  serves the same operation in the same root, so a plugin never takes a build
  Stim already runs and never makes a root ambiguous.
- A target key or field this Stim does not know rejects the manifest. A
  command that Stim would run while ignoring part of its declaration is worse
  than an entry `stim plugin list` reports as rejected.
- Maintainer decision: "Sure", 2026-11-28
  ([comment](https://github.com/appandflow/stim/issues/6599#issuecomment-7236966014)).
  It answered whether to build the Android target first. The field name
  `targets`, the command shape and the yield rule are choices of the pull
  request that added them, not the maintainer's words.
- The list is read again when `config.json` or a named `package.json` changes
  on disk, so stimd follows `stim settings set plugins` without a restart. A
  module it already imported does not follow; see the stamp rule above.

## JSON payloads

Within 2.x a `--json` payload, a `logs --json` record and an API result only
gain fields and enum values. `website/docs/commands.md` ("JSON stability within
2.x") names the parts that carry no compatibility. Results retain `exitCode`
and `ok` where those fields are defined, along with their platform-specific
run and build facts.
Keep the current settings and flags for 2.0. Normalize run and build JSON
only with coordinated Desktop and CI decoder updates, subject to the JSON
compatibility rules.

## The gate

`scripts/plugin-api-report.mjs` freezes `stim/plugin` (`plugin.api.txt`), the
package root (`api.api.txt`), `stim/ci` (`ci.api.txt`) and
`stim/cache-manifest` (`cache-manifest.api.txt`). Each line names its
declaration and union branch, and whether it sits in a parameter list.

- A removed or changed line needs the integer of the kind that owns it bumped,
  and named as `<kind> <integer>` under `## Removed (breaking)` in the release
  notes: a plugin kind's `*_API_VERSION`, or `STIM_API_VERSION` for the
  package root, `stim/ci` and `stim/cache-manifest`.
- A new required member breaks when the other side builds the object: what an
  interface a plugin implements returns to Stim (`CacheProvider`,
  `CacheProviderModule`, `BuildCacheCapability`, `FileCacheCapability`,
  `Transport`, `TransportModule`, `HostedAgentDriver`, `AgentDriverModule`,
  and the types they return, and `ProjectPluginManifest`, which a plugin's
  `package.json` holds), or what a caller passes to an exported function
  or a `StimClient` method, and the types those reach.
- An added optional parameter, a wider union and a new enum value are
  additive, as the JSON rule says. A narrower one breaks.
- A wider union in a type Stim builds and hands to a plugin breaks, because
  an existing plugin never handled the new value.
- Grouping parentheses in a type, as in `type StimBuildOptions = ((A & {`, are
  not a parameter list, so members inside them are checked like any other.
- A line tagged `@internal`, or of a declaration only `@internal` members
  reach, changes without a bump; the baseline is still refreshed. One
  `@internal` half of a merged interface does not exempt the public half.
- A pull request and the merge queue also compare the reports with the base
  branch's baselines, so a hand-edited baseline fails.

A known limit: the gate reads a `(` that ends a line as grouping, because
nothing follows it on that line. A callback parameter list split over lines
(`onProgress?: (` then `event: StimProgress`) is then not marked as parameters,
so adding a parameter to it reads as a new required member and asks for a bump.
This errs toward a bump, and no such line is in the reports today.

The reports were reset once, in #5613, with `--reset`, so every integer is 1
at 2.0.0. The base comparison accepts a reset only when the base's own
`.github/next-version` names a later major than the base's packages carry,
and the base's baseline does not already record one. A baseline that drops the
base's reset header fails. Read from the base, these files cannot be edited by
the pull request that resets, so a reset cannot recur after 2.0.0 or in a
later pull request.

## Provenance

**Maintainer decision:** "Keep new names" (2026-11-13) for `buildCacheDir`,
`waitSeconds`, `errorsOnly` and `previewGarbage`.
[Rename decision](https://github.com/appandflow/stim/issues/5685#issuecomment-6857364673).

**Maintainer decision:** "yes" (2026-11-13) to keeping the cache provider
contract and both `exitCode` and `ok`.
[Contract decision](https://github.com/appandflow/stim/issues/5685#issuecomment-6862867536).

The maintainer recorded the remaining 2.0 decisions on 2026-11-13.

> keep the current settings and flags for 2.0. Normalize run/build JSON only if
> Desktop and CI can ship their decoder changes together. The API renames and
> cache provider contract already decided in #5685 stand.

[Settings, flags, and JSON decision](https://github.com/appandflow/stim/issues/5592#issuecomment-6864811267).

The API review proposed removing the unused optional
`SettingsPayload.unknown[].replacement` during the one-time reset. The field
remains in the public `StimSettings` declarations and API report. Its removal
is deferred to a future versioned API change under the gate above.
[Review note](https://github.com/appandflow/stim/issues/5592#issuecomment-6842811722),
[public API report](../packages/stim-cli/api.api.txt).

**Maintainer decision:** "Yes, lets build the plugin and test end to end"
(2026-11-27), to building the `project` kind with a machine setting that lists
plugins, detection from the manifest only, and an experimental kind that loads
from outside the package.
[Project kind decision](https://github.com/appandflow/stim/issues/6599#issuecomment-7231963979).
The setting's name, `plugins`, and the absolute directory reference are the
implementing agent's choices; the maintainer has not stated them. The
reference by name follows D8 and the package-name decision of 2026-11-29,
both quoted in
[Frozen and experimental plugin kinds](#frozen-and-experimental-plugin-kinds).
