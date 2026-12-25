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

`@stim-cli/agent-driver` also defines an internal contract for built-in local
drivers, the tools an agent drives this machine's devices with. Stim bundles
the first-party ones, `agent-device` and Argent (`@stim-cli/agent-driver-argent`),
and reads them in process. The contract adds no plugin kind, nothing loads it
from outside the package, and the hosted driver contract and `stim/plugin` do
not change. A driver's metadata module imports nothing at run time, so the
`status` and `net` closures stay small; its doctor check and action reader live
in their own modules, which only `stim doctor` and `stim logs` load.
Maintainer decision: "I actually like that it is if its the case" / "Yes lets do that and start on local refactor too", 2026-12-09
([#7231](https://github.com/appandflow/stim/issues/7231)).

The `agentDriver` setting (project and machine scopes, overridden by
`STIM_AGENT_DRIVER`) chooses which local driver Stim's launch output names for
this machine's owned devices: `auto` (the default), `agent-device`, or
`argent`. `auto` resolves to `argent` when Argent is installed on `PATH` or in
the project (`node_modules/.bin/argent` or `@swmansion/argent`) and
`agent-device` is not available via `resolveAgentDevice`, and to `agent-device`
otherwise (including when both or neither are installed). `stim status --json`
exposes `{ setting, resolved }` on each environment as `agentDriver`. Launch
hints keep hosted `host.agent.command` and EAS Simulator output unchanged; for
local owned iOS simulators and Android emulators when `argent` is resolved,
they print `stim argent describe --platform <ios|android> --udid <id>` (with
`--slot <name>` when slotted), while macOS apps and verified web pages keep
their `agent-device` guidance with an `argent` note stating that Argent applies
only to local iOS and Android devices.
Maintainer decision: "auto can be default", 2026-12-09
([#7232](https://github.com/appandflow/stim/issues/7232)).

`stim argent` is the scoped CLI wrapper for `argent run <tool>`, sitting beside
`stim agent-device` and backed by `@stim-cli/agent-driver-argent/plan` (kept
outside `/local` and `/call-log` so the `status` and `net` closures stay small
and dynamically imported by the command). It selects the workspace's local owned
iOS simulator, owned Android emulator or leased phone by `--platform` and
`--slot`, revives an idle-stopped workspace first, refuses with `STIM_BAD_ARG`
foreign device selectors, linked or non-loopback remote tool-servers
(`ARGENT_TOOLS_URL`, `link.json`, or persisted `tool-server-*.json` records,
including before named-tool `--help`), conflicting Android ADB server ports or
sockets, lifecycle and host-wide tools (`boot-device`,
`stop-all-simulator-servers`, `stop-metro`, `update-argent`, `list-devices`),
and any tool outside its explicit allowlist of device-scoped UI, inspection and
app tools. It resolves project-local `node_modules/.bin/argent` and
`@swmansion/argent` before `PATH` (resolving JS entrypoints directly under
Node.js so Windows shims avoid `cmd.exe`), places `--udid <id>` before forwarded
tool flags and passes `ARGENT_UDID` (plus `ANDROID_ADB_SERVER_PORT` on Android),
passes Argent's stdout and exit code through untouched, publishes live presence
(including normalized tap and swipe gestures), and appends
`agent_action`/`agent_failed` records with durations and
`presencePublished: true` to the workspace's `argent-agent.ndjson` log. When
`agentDriver` resolves to `argent`, local owned iOS and Android launch output
prints `stim argent describe --platform <ios|android> --udid <id>` (with
`--slot` when slotted).
Maintainer decision: "ok for 2 to", 2026-12-09
([#7233](https://github.com/appandflow/stim/issues/7233)).

The `project` kind is experimental as well, and it is the one experimental kind
that loads from outside the package. A project plugin is a directory whose
`package.json` declares `stimPlugin.kinds.project` and a `stimPlugin.project`
block (`ProjectPluginManifest`: `id`, `name`, `markers`, the optional
`targets`, from `kinds.project` 2 the optional `module`, and under 3 the
optional `packageDependencies` and `ownedDirs`). The block and, from 2, the
module interface (`ProjectPluginModule`) are the whole contract,
so the kind exposes no host internals, and its integer may change in a minor
release like the other two.

- Stim reads the manifest to detect a project, list its platforms and refuse
  an operation, and imports no module for any of them. Project detection is
  synchronous and runs in `status`, `stop`, `logs`, discovery and stimd; a
  `detect()` function would put plugin code in every one of them.
  Maintainer decision: "I think plugins can be code as long as we don't execute any code while running regular commands for projects of other types", 2026-11-28
  ([comment](https://github.com/appandflow/stim/issues/6599#issuecomment-7242137981)).
- Stim loads the module only for selected iOS runs, plans, builds and doctor
  checks, for the same Android ones when the module builds the Android target
  (below), for `stim doctor` in a folder the plugin serves (the top-level
  `doctor`, below), in a build machine's job for an offloaded build of a
  plugin Stim installed (below), and, for a plugin `plugins` names, when a cleanup pass
  reaches an output folder its manifest declares (Project plugin output
  members). Plain `stim doctor` can include iOS checks. Discovery, unrelated
  commands and machine-access requests leave the module unloaded.
- The whole folder is excluded when Stim recognises a built-in project there,
  regardless of which operations the built-in serves. This includes React
  Native, Expo and their conventional native subfolders, Swift packages,
  native Android projects with Gradle settings and a wrapper, and Xcode
  containers, including macOS-only ones and those without a runnable iOS
  scheme. Stim also skips the module when it cannot read files needed for
  recognition. An ordinary Node manifest or the rootless browser adapter
  alone does not establish a built-in project folder. If the exclusion
  blocks the plugin's iOS operation, Stim reports `STIM_NO_PROJECT`.
  Maintainer decision: "No, block it in all built-in project folders", 2026-11-29
  ([comment](https://github.com/appandflow/stim/issues/6599#issuecomment-7286853100)),
  answering whether a plugin may run for iOS in a folder that holds all its
  markers where a built-in integration handles only Android.
  For React Native and Expo native folders, Stim checks for an app ancestor
  whose conventional `ios` or `android` directory resolves to the same folder.
  It considers ancestors of the supplied path and the resolved folder.
  It does not search other directories for symlinks pointing back to the
  folder. A direct visit to an external symlink target needs its own
  built-in project evidence if neither ancestor chain identifies an owner.
  On run-op v1 the SDK sends the original path separately from the resolved
  project root, including when the paths are identical. The engine verifies
  that both refer to the same directory. Older SDKs may have erased the
  original path, so a selected module-backed iOS operation requires an SDK
  upgrade when that path is missing or unverifiable. Built-in operations and
  manifest-only plugins continue to work over run-op v1.
- One plugin serves a project: the first entry whose detection matches the
  folder serves every platform there, and a later entry never serves or
  loads in that folder (Project plugin detection). A built-in integration
  that serves the operation takes precedence.
- Stim accepts `kinds.project` 1, 2 and 3 and refuses any other integer with
  `stim engine update`. A 1 manifest reads as it always did: `android` is its
  only target, and a `module` it names is ignored. A 2 manifest may name
  `module`, a relative path of plain segments, and may also declare
  `targets.ios`, an empty object, which requires `module`. Under 3,
  `targets.ios` may hold `launch` and `targets.android` may hold `launch`
  (Project plugin launch data), and `targets.android` may leave out `build`,
  which requires `module`: the module then builds Android. The manifest
  cannot say which members the module gives, so each load site requires the
  member it calls: `ios` for an iOS operation, `android` for an Android
  operation of a target the module builds, the output members for a
  cleanup pass, and `doctor` for the top-level doctor, whose absence means no
  findings. A 3 manifest may declare everything a 2 manifest may, and the
  detection fields of Project plugin detection; a 1 or 2 manifest that
  declares those is rejected. Under 3 the `stimPlugin.project` block is
  strict: a key Stim does not know in the block, in a target, in
  `targets.ios`, in a `launch` block, or in an `outputs`, `caches` or `headroomGb` entry rejects
  the manifest, and every such rejection ends with the `stim engine update`
  remedy, so `stim plugin update` keeps the installed version. A 1 or 2
  manifest reads exactly as before: an unknown key in the block is ignored,
  as a 2.3.0 engine ignores it, and its rejections keep their wording.
  Maintainer decision: "Accept all (Recommended)", 2026-12-04
  ([comment](https://github.com/appandflow/stim/issues/6912#issuecomment-7423107837)),
  answering, among other questions of the [design on #6912](https://github.com/appandflow/stim/issues/6912#issuecomment-7423038074), "Add
  `kinds.project` 3?", whose recommendation was "Yes. 2 shipped in 2.3.0,
  and a 2.3.0 engine silently ignores unknown top-level keys, so new
  behaviour on a 2 manifest would half-work there."
- The module is a file inside the plugin directory, both resolved through
  symbolic links. The selected operation imports it by file URL in its worker
  and calls `createProjectPlugin(host)` once. The host exposes the project root,
  an abort signal and an `exec` that runs programs in the root with no shell
  through the parent Stim process. The factory returns `ios` (`ProjectPluginIos`).
  Its required members, `build` and `result`, give the build program and
  environment for the selected scheme, configuration, simulator and
  architecture, and the app and diagnostics read from its output. Optional
  members give the scheme and configuration check, the bundle id, simulator
  needs, whether a build is incremental, doctor findings, the reason the
  build is not cached and a cache plan; a member left out takes the default
  its type states: every scheme and configuration accepted, no bundle id, no
  simulator need, unknown incrementality, no findings, a reason naming the
  plugin and no cache.
  Stim keeps the simulator, the build's process, the launch, the cache
  decision and the logs, and runs the build through
  [LLP 0014](./0014-native-builds.decision.md#use-fixed-invocations). A
  module that is missing, resolves outside the directory, fails to import,
  lacks the export or a required member, has an optional member that is not
  a function, throws, or returns a value of the wrong shape refuses the
  operation with `STIM_NO_PROJECT`, naming the plugin and the reason; Stim
  never falls back to another integration. When the module fails to load or
  its factory or `ios` object has the wrong shape, the remedy sends the
  author to `stim doctor --platform ios` in the project folder, which loads
  the module; `stim plugin test` does not import it. When a member throws or
  returns the wrong shape, the remedy names that member. A plugin's iOS
  build is cached only through its module's cache plan
  ([Project plugin build cache](#project-plugin-build-cache)).
- Under `kinds.project` 3, a `targets.android` without `build` is built by
  the module, which loads for an Android operation exactly as for an iOS one:
  the same admission, worker, limits, environment and refusals, with
  `stim doctor --platform android` in the remedy. The factory returns
  `android` (`ProjectPluginAndroid`). Its required members, `build` and
  `result`, give the build program and environment for the selected variant,
  release flag and emulator ABI (null for every ABI), and the APK, absolute
  or relative to the project root, and diagnostics read from its output.
  `variantProblem`, `buildTool` and `doctor` are optional and take the
  defaults their type states: every variant accepted, the `module` path,
  no findings. Stim runs the build in the root with no shell, adds
  `ANDROID_HOME` when neither it nor `ANDROID_SDK_ROOT` is set and Stim's SDK
  exists, as the native Gradle build does, and trusts the APK only after an
  exit with code 0; then it verifies the APK and reads its package as for a
  declared build, and installs and launches it on the owned emulator. The
  build is cached only through the module's cache plan
  ([Project plugin build cache](#project-plugin-build-cache)) and never
  offloaded, and a physical or hosted device refuses,
  as for a declared build. A `targets.android` that declares `build` runs it
  and never loads the module for Android.
  Maintainer decision: "Accept all (Recommended)", 2026-12-04
  ([comment](https://github.com/appandflow/stim/issues/6912#issuecomment-7423107837)),
  answering, among the questions of the design on #6912, "Record D2 as: the
  module returns plain data and commands, Stim runs the commands and keeps
  the simulator, the cache decision, signing and the launch?" with its
  recommendation, and starting the stack whose fourth pull request is this
  target. Choices of that pull request, not the maintainer's words: the
  member names and which are optional, `build` and `result` mirroring `ios`,
  the `ANDROID_HOME` default, the exit-code rule, and reusing the iOS
  admission and worker unchanged.
- A plugin added with `stim plugin add`
  whose `ios` declares the optional `offload` object
  (`ProjectPluginIosOffload`) may build on a build machine
  ([LLP 0009](./0009-build-offload.decision.md#plugin-builds)); a plugin
  loaded from a directory always builds on the client. `offload` needs
  `plan` and `check`, and its other members take the defaults their type
  states. A build machine's job loads the module from the
  job's own copy of the install of the same package, version and integrity
  that its own `plugins` setting turns on, never in a built-in project
  folder, in the same worker
  with the same limits and the same environment without `STIM_ACCESS_TICKET`.
  `offload` is additive under `kinds.project` 2, and 2.3.0 shipped it with
  that integer; this is a choice of the pull request for
  [#6741](https://github.com/appandflow/stim/issues/6741).
- `ios.buildTool`, a string read once when the module loads, is the tool
  Stim names as running the build in its progress line and a failed build's
  report; without it Stim names the `module` path. A `doctor` finding may
  carry `code`: a lowercase letter, then lowercase letters, digits and
  hyphens, at most 64 characters; any other value fails the check like any
  other wrong shape. Stim keeps the code in `stim doctor --json` only for a
  plugin Stim installed and drops it for a plugin loaded from a directory.
  Finding codes are one flat namespace that
  Stim and Desktop match on; an installed package of any name gets them
  (Plugins installed from npm). `doctor` and every `host.exec` it
  awaits share one member limit, so a check that probes tools sizes each
  probe's `timeoutMs` to fit it. `stim status` keeps the
  `project: <name> (plugin <package>)` line and appends `, app: <bundle id>`
  when the workspace record holds a bundle id: the one the plugin's
  `bundleId()` gives before a build, or the one a local `stim ios` run reads
  from the built app. It reads the record only. Both members are additive
  under `kinds.project` 2. These are choices of the pull request for
  [#6767](https://github.com/appandflow/stim/issues/6767).
- The object `createProjectPlugin(host)` returns may give a top-level
  `doctor`, with or without `ios`. Every `stim doctor` of a folder the
  plugin serves, unscoped or with `--platform ios` or `android`, reports its
  findings, for the plugin serving each platform the doctor checks; the
  unscoped doctor checks macOS, so a plugin serving only macOS reports there. An iOS
  doctor runs it, then `ios.doctor`, in the plugin's iOS worker, and runs
  `ios.doctor` and the build machine plan in a new worker when the
  top-level call ended the first; otherwise it runs in a fresh worker whose host is bound to the project root, under
  the doctor's environment without `STIM_ACCESS_TICKET`, and ends after the
  call. For a target the module builds, `stim doctor --platform android`
  runs it, then `android.doctor`, in one Android worker, and a doctor that
  also checks iOS runs it in the iOS worker and only `android.doctor` in the
  Android worker, so it reports once; when the iOS worker does not load, the
  Android worker runs it. Startup and the call have the 30-second limits, and a call that
  fails, runs past its limit or returns the wrong shape reports the finding
  `ios.doctor` reports; a module that does not load reports that the plugin
  cannot load. Stim never loads it in a built-in project folder, for a
  plugin that is off, for a machine-access request, or when the SDK does not
  send the supplied project path, and finding codes follow the rule of
  `ios.doctor`. Right before that worker loads the module, Stim reads the
  plugins and the markers again, and reports that the selection changed
  instead when they no longer select the plugin and its module. A
  `doctor` that is not a function fails only a doctor call, with that
  finding, so the iOS and output members of the same module still serve.
  Inside an SDK report, which has a 60-second budget, the plugin's doctor
  startups and calls share a deadline 20 seconds before the report's; a
  call cut by it reports the failure finding, and a step that finds no
  time left reports one finding that the report had too little time.
  Maintainer decision: "Yes, allow it", 2026-12-01
  ([comment](https://github.com/appandflow/stim/issues/6599#issuecomment-7321661814)).
  It answered "allow a plugin module without an iOS target?" with "A
  `kinds.project` 2 plugin may name a `module` for a top-level `doctor`
  member and the output cleaning members, without declaring `targets.ios`.
  Unlocks a Godot doctor (binary, templates, the emulator frame-pacing
  finding) and cleanup of `.godot/imported` and caches while keeping
  `export_credentials.cfg` and editor state." Choices of the pull request
  for [#6783](https://github.com/appandflow/stim/issues/6783), not the
  maintainer's words: allowing `module` on any 2 manifest and leaving each
  load site to require its member; the member name `doctor` and its shape,
  that of `ios.doctor`; running it for every doctor of a folder the plugin
  serves while `ios.doctor` runs only when the doctor checks iOS, so a
  plugin with no `targets` gets no doctor; running
  both in one worker for an iOS doctor, with a new worker for the rest when
  the top-level call runs past its limit, and the top-level one in its own
  worker otherwise; rereading the selection before that worker loads;
  failing only the doctor call for a `doctor` that is not a function; the
  shared deadline inside a report and its 20-second reserve;
  reporting nothing in a built-in project folder, judged from the supplied
  path, which `--platform android` keeps for this check although it finds
  the project root from the resolved path; skipping it when the supplied
  path cannot be verified; and ignoring a `module` a 1 manifest names, as
  before.
- Each selected operation starts a fresh worker. Startup, including import
  and factory execution, has a 30-second limit. Each member call has a
  separate 30-second limit. Stim ends the worker and aborts and drains
  outstanding `host.exec` work when the operation ends, including on failure
  or cancellation. A new operation reads updated plugin code.
- The worker isolates the module's lifetime and shares Stim's OS permissions.
  Its environment, the environment Stim passes to its members, and that of the
  programs it runs through the host omit `STIM_ACCESS_TICKET`.
  Children spawned directly by the module fall outside the host's exec drain.
- Maintainer decision: "Accept all", 2026-11-28
  ([comment](https://github.com/appandflow/stim/issues/6599#issuecomment-7248276376)),
  which accepted D2 as shown: "The module returns plain data; Stim keeps the
  simulator, cache and launch code". The factory export and its name, the
  host object's members, the field names `module` and `targets.ios`, the
  `ProjectPluginIos` members, which of them are optional and their
  defaults, the worker lifecycle, the two limits, the refusal code and its
  remedies, and the module path check in `stim plugin test` are choices of
  the pull requests for #6680 and #6717.
- The machine setting `plugins` names the directories. A project setting, as
  `cache.provider` is, resolves from a project's `package.json`, which a
  repository of another framework does not have. An entry is an absolute
  directory or a package `stim plugin add` installed, by package name, short
  name or `<package>@<version>` (Plugins installed from npm).
- The `stim` package ships no plugin. Each plugin of this repository is the
  workspace package `packages/plugin-<name>`, published to npm and installed
  with `stim plugin add`. Its package name, `@stim-cli/plugin-<name>`, is
  its unique id, and `<name>` is its short form, derived from the package
  name. `plugins` accepts both forms, and both name the same plugin,
  so a second entry for a plugin an earlier entry turned on is rejected.
  `stimPlugin.project.id` stays separate: it is the project type the plugin
  provides. The Godot plugin is the first, `@stim-cli/plugin-godot` or
  `godot`. A plugin no entry names is off, so it reserves no id; one that is
  named takes its project id like any entry, in list order. A name with no
  install is an entry `stim plugin list` reports as rejected, with the
  `stim plugin add` command. Stim 2.2.0 and 2.3.0 shipped these plugins
  inside the `stim` package, at `dist/plugins/<name>`, until the maintainer
  decision of 2026-12-01 in Plugins installed from npm.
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
- Each `packages/plugin-<name>` is a publishable npm package under its
  package name, with its own version line, independent of Stim's: Exact and
  Godot start at 1.0.0. Its `files` lists the plugin's files plus `README.md`
  and `LICENSE`, and a test checks that `pnpm pack` holds exactly
  `package.json` and those files.
  Maintainer decision: "Go with all four", 2026-12-01
  ([comment](https://github.com/appandflow/stim/issues/6599#issuecomment-7321661814)),
  whose fourth part keeps the plugins in this repository, published as
  `@stim-cli/plugin-*` with their own versions.
  Maintainer decision: "Both 1.0.0", 2026-12-01
  ([comment](https://github.com/appandflow/stim/issues/6599#issuecomment-7322769394)).
  NitroUI stayed private at 0.x while its stack was built, and publishes at
  1.0.0 with its row in `known-plugins.ts`.
  Maintainer decision: "Accept all (Recommended)", 2026-12-04
  ([comment](https://github.com/appandflow/stim/issues/6912#issuecomment-7423107837)),
  answering, among other questions of the [design on #6912](https://github.com/appandflow/stim/issues/6912#issuecomment-7423038074),
  "Version line for `@stim-cli/plugin-nitro-ui`: 0.x in the repo until a
  real run, then 1.0.0?", whose recommendation was "Yes, matching "Both
  1.0.0" for plugins that had shown parity."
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
  are whole arguments and the only placeholders. The build is not cached,
  since only a module's cache plan keys a plugin build, and never offloaded,
  and a physical or hosted device refuses. Under 1 and 2 `build`
  is required; under 3 a target without it is built by the module (above).
- Under `kinds.project` 2, `targets.macos.build` declares a macOS build with
  the Android command rules and `"output": "app"`: a `debug` list and an
  optional `release` one. `stim macos` runs `debug` with `{output}` a path
  ending in `.app`, then re-identifies, re-signs and launches the bundle it
  wrote like a Swift package's app
  ([LLP 0014](./0014-native-builds.decision.md#use-fixed-invocations)). It
  builds no `release`, since `stim macos` has no configuration selector. The
  build is not cached, since only a module's cache plan keys a plugin build,
  and never offloaded. `--remote` and `macos.remote` place the app like a
  Swift package's: a hosted launch sends the bundle built here to the remote
  Mac, which checks, re-signs and launches it as it does any client app
  ([LLP 0010](./0010-hosted-devices.decision.md)), so the plugin needs nothing
  on that Mac ([#7040](https://github.com/appandflow/stim/issues/7040)). The
  host re-signs it ad hoc like any hosted app, so the hosted copy runs without
  the export's entitlements and hardened runtime; `--remote local` runs it with
  them. Keeping the hardened runtime without the entitlements would stop a
  Godot export that loads a GDExtension or runs .NET, and the sandbox and
  runtime restrict only the client's own code, which LLP 0010 already lets the
  host run unsandboxed. This is a choice of the pull request for #7040. The plugin that serves the folder builds macOS when
  it declares a macOS target, and a Swift package in the same root keeps its own macOS build. The
  macOS-only manifest needs no `module`. An optional `targets.macos.resources`
  names at most 4 plain file names whose text, at most 4096 characters with
  `{bundleId}` replaced by the workspace's bundle id, Stim writes into
  `Contents/Resources` before signing, refusing a file the export wrote and
  two names that differ only in case or Unicode form, which one macOS folder
  holds as one file. It exists because Godot picks `user://` from the project
  name, not the bundle id: the Godot plugin writes an `override.cfg` setting
  `application/config/custom_user_dir_name` to the bundle id, so worktrees of
  one game keep separate saves the way a Swift package app's data follows its
  bundle id. Godot 4.6 and later export templates change directory to
  `Contents/Resources` at start and read `override.cfg` from there; 4.5 and
  earlier read it from the working directory, which `stim macos` sets to the
  project root, so their worktrees share saves. The plugin declares no Godot
  version, so Stim cannot refuse an older one, and `Contents/MacOS`, which
  every version reads, holds only code: a text file there fails
  `codesign --verify --strict`. `XDG_DATA_HOME` is ignored by
  Godot on macOS, no command-line flag sets the folder, and a per-launch
  `HOME` would move every other path the game reads. These are choices of the
  pull request for [#6784](https://github.com/appandflow/stim/issues/6784)
  under the maintainer decision quoted in LLP 0014.
- For version 1 and manifest-only Android targets, a match yields an
  operation to a bundled integration that serves it in the same root.
- A target key or field this Stim does not know rejects the manifest. A
  command that Stim would run while ignoring part of its declaration is worse
  than an entry `stim plugin list` reports as rejected.
- Maintainer decision: "Sure", 2026-11-28
  ([comment](https://github.com/appandflow/stim/issues/6599#issuecomment-7236966014)).
  It answered whether to build the Android target first. The field name
  `targets`, the command shape and the yield rule are choices of the pull
  request that added them, not the maintainer's words.
- The list is read again when `config.json` or a named `package.json` changes
  on disk, so stimd follows `stim settings set plugins` without a restart.

## Project plugin detection

A folder is a project of a plugin's type when it holds every file `markers`
names and, when the manifest declares `packageDependencies`, its
`package.json`, read as JSON with no module resolution, declares one of those
names in `dependencies`, `devDependencies` or `peerDependencies`.
`package.json` then need not be a marker. A `package.json` that is missing or
does not parse means no match and never an error, so one broken file in an
unrelated folder does not disturb `status`. `packageDependencies` holds 1 to 8
npm package names, and a `known-plugins.ts` row carries the same field. This is
the data form of the rule by which Stim recognises React Native and Expo.

`ownedDirs` names up to 4 folders directly in the project root that belong to
the project, each a plain file name; a declared folder that does not exist is
ignored. The plugin's match returns them as owned roots, so a command run from
`ios/` or `android/` of the project resolves to its root, and an operation run
there prints "belongs to the project at ...", as in the native folders of a
React Native app. An owned folder, and any folder inside it, is never a
project root of its own, even when it holds a `package.json` or
`Package.swift` of its own tooling; a command run there resolves to the
project that owns it. The rule that blocks a
module in a built-in project folder still judges the root the module would
run in.

A plugin's cleaner (Project plugin output members) runs for an output folder
only when the project beside it declares one of the plugin's
`packageDependencies` and, for a folder no known plugin's row claims, no
earlier plugin serves that project; otherwise Stim keeps the folder whole, as
it keeps the output of a plugin whose code it does not load.

Both fields are `kinds.project` 3 only.

One plugin serves a project. Of the entries `plugins` turns on, the first
whose detection matches the folder serves every platform and every operation
there; Stim never picks a plugin per platform. A later entry that also matches
never serves the folder or loads its module there.

Discovery recognises a folder that an accepted entry matches, with or without
targets, and does not list the folders it owns as separate projects
([LLP 0004](./0004-discovered-checkouts.decision.md#plugin-projects-in-discovery)).

Maintainer decision: "Accept all (Recommended)", 2026-12-04
([comment](https://github.com/appandflow/stim/issues/6912#issuecomment-7423107837)).
Among the questions of the [design on #6912](https://github.com/appandflow/stim/issues/6912#issuecomment-7423038074) it answered "Detection by
`packageDependencies` plus `ownedDirs`, or by path markers?", whose
recommendation was "`packageDependencies` and `ownedDirs`", and "The
one-plugin-per-project rule is not on `main` yet. Should PR 1 implement it
(one match serves every platform, no per-platform pick) and record it in LLP
0023?", whose recommendation was "Yes, in PR 1, before more per-platform
fields exist."

Choices of the pull request that added `kinds.project` 3, not the maintainer's
words:

- A later entry does not serve the folder when the first match refuses it,
  for example an iOS module in a native folder a React Native app owns, or
  declares no target for the operation. The first match answers with its own
  refusal.
- An npm package name is lowercase, with an optional scope, at most 214
  characters.
- An owned folder, or a folder inside it, holding its own `package.json` or
  `Package.swift` is not a root; this holds for `ownedDirs` only, and a React
  Native app's native folders keep the rule they had.
- The cleaner check above, which keeps the folder whole rather than hand it
  to another plugin's cleaner or to Stim's own remover. A folder a known
  plugin's row claims still goes only to that plugin's install, as before.
- The cleanup rule for a folder recognised only through a plugin manifest
  matches markers alone and does not read `packageDependencies`. It treats
  more folders as plugin folders, which keeps more.
- The integer refusal names the engine's reader only. A `stim` on `PATH`
  older than the engine still answers with its own older reader; Stim doctor
  already reports that package.

## Project plugin manifest data

A `kinds.project` 2 manifest may also state what Stim knows about the files
of its project type, as data Stim reads without the module: `outputs`
(`ProjectPluginOutput`), `caches` (`ProjectPluginCache`) and `headroomGb`.
They are the shape of the data core held for its built-in Exact integration,
so a plugin can state everything that integration stated outside its build
path; the `exact` plugin states it in its manifest (Exact is a plugin,
below).

Maintainer decision: "Yes, manifests only", 2026-11-30
([comment](https://github.com/appandflow/stim/issues/6599#issuecomment-7296167367)).
It answered "Should Stim read the manifests (data only, never code) of shipped
plugins that are not enabled? That keeps an Exact app's build folder
protected from cleanup and lets Stim tell the user to enable the plugin when
it sees an Exact app." The chosen option: "Cleanup, discovery and refusal
hints use the shipped manifests whether or not the plugin is enabled; no
plugin code ever runs unless enabled."

Maintainer decision: "I think i am actually fine with machine wide processes
loading plugins, lets avoid when we can, but i don't want to keep stuff in
core from plugins", 2026-11-28
([comment](https://github.com/appandflow/stim/issues/6599#issuecomment-7247747494)).

Maintainer decision: "I would really prefer to get feature parity tho before
removing and release exact as plugin", 2026-11-30
([comment](https://github.com/appandflow/stim/issues/6599#issuecomment-7295818565)).
So the data covers everything the built-in Exact integration states outside
its build path before Exact moves.

- Stim reads the manifest of each plugin `plugins` turns on, installed or a
  directory. For every plugin of this repository it also reads the copy of
  its markers and outputs in `known-plugins.ts` (Plugins installed from npm),
  installed or not, as a floor: a manifest adds to it and never removes it,
  so the plugin's folders stay protected before it is installed and whatever
  an installed manifest omits. A plugin that no accepted entry turns on
  reserves no id, serves no operation and loads no module. The built-in data and the manifest data together are what
  the build-output trims and deletes, worktree warm, discovery's detection
  files, rung 9's cache report and the build headroom default read.
- `outputs` lists at most 8 build-output folders, each a Cargo `target/` in
  shape, which the Cargo trims and deletes of
  [LLP 0005](./0005-cargo-target.decision.md#which-targets-stim-manages)
  manage: `dir`, a folder directly in the project root; `beside`, 1 to 16
  files beside it that make it this type's output; and the optional
  `deletedWhole`, `notCopied`, `ownedEntries`, `keptFiles`, `unenteredDirs`,
  `notProfiles` and `useRecord`. Every name is a file name, as a marker is.
  An empty `beside` list is refused: it would claim every folder of that name
  in any project.
- `caches` lists at most 8 folders under the home folder (`inHome`, 1 to 8
  file names) that pressure rung 9 reports with `label` and `note`,
  one line each, and never deletes. Two declarations of one folder report it
  once.
- `headroomGb` gives the GB a cold build writes, for `ios` and `android`, above
  0 and at most 1024. A plugin build takes the value of the plugin that serves
  it, read from that plugin's manifest; the selection id of every plugin
  build is the same, so the lookup does not go through it.
- Every marker of those manifests is a detection file for discovery's safety
  gate, and discovery recognises a folder holding every marker of a plugin in
  `known-plugins.ts`, installed or not.
- When no project is found from a folder and it, or a folder above it, holds
  every marker of a plugin in `known-plugins.ts` that no accepted entry turns
  on, the `STIM_NO_PROJECT` refusal and `stim doctor` name the plugin's
  package and print `stim plugin add <package>`. The folder otherwise stays an unknown
  folder, as the design revision on #6599 (section 7) proposed. A
  `known-plugins.ts` row carries the plugin's `ownedDirs`. A native Xcode or
  Gradle project found in one of those folders of such a project, or inside
  one, such as a NitroUI app's `ios/` or `android/`, reports no platforms and
  refuses `ios`, `android` and the dev server the same way, unless a plugin
  serves the project. Its own problem, such as no runnable target, comes
  first. A plugin that owns no folders, such as Godot or Exact, leaves a
  native project inside its folder, such as an iOS export, a plain native
  project.
- No plugin code runs for any of this. A plugin's declared output beside its
  project is listed as build output. For a plugin `plugins` does not name, or
  one whose manifest names no module, that output is kept whole by the whole
  delete, and a `target/` holding its `useRecord` is kept by the trims and by
  every whole delete, with or without the use dating, because only the
  plugin's module reads those records and cleans that folder, and Stim does
  not load it. The `known-plugins.ts` copy of Exact's output is its manifest's
  `target` output verbatim, so a not-installed Exact app keeps every
  protection the manifest gave it. For a plugin `plugins` names, the module's output members do
  both (Project plugin output members). Only the members of a known plugin's
  own package, installed by Stim, serve the table's copy of its outputs: an
  entry of that package loaded from a directory has no members, and another
  plugin's cleaner never gets a folder the copy claims, which stays whole.
- A folder recognised only through a plugin manifest has no regenerable
  outputs but those its manifest declares
  ([LLP 0004](./0004-discovered-checkouts.decision.md#plugin-folders-get-only-their-declared-build-output)).
- Choices of the pull request for #6739, not the maintainer's words: the keys
  live under `kinds.project` 2 (the coordinator's choice, made before 2.3.0
  shipped 2 with them), and a 1 manifest that declares any of them is rejected rather
  than read without them; an unknown field inside an entry rejects the
  manifest; the limits above; reading the data from the stim package's
  shipped plugins at most once per process; keeping a plugin's declared
  output whole instead of handing it to the remover until a plugin member can
  clean it; the refusal wording and the printed command, which keeps the
  entries already set because `stim settings set` replaces the list; and
  leaving a folder of a shipped plugin that is off an unknown folder for
  every other command.

## Project plugin launch data

Under `kinds.project` 3, `targets.ios.launch.arguments` lists the arguments
`simctl launch` passes after the bundle id, and `targets.android.launch.extras`
maps names to values that `am start` passes as string extras (`--es`). A 1 or
2 manifest that declares either `launch` is rejected. The values are static:
at most 16 of each, every value a string of at most 256 characters with no
control character, and every extra name matching `[A-Za-z_][A-Za-z0-9_.]*`.
A value holding `{name}` is rejected with the `stim engine update` remedy:
placeholders are reserved for values Stim computes, starting with
`{devServerUrl}` for the dev server launch data of the
[design on #6912](https://github.com/appandflow/stim/issues/6912#issuecomment-7423038074)
(section 5.1). `devServerArguments` and `devServerExtras`, beside these
fields, take `{devServerUrl}` (Project plugin dev server, below).

Stim reads the launch data from the manifest only when it plans a launch, and
writes the values it passed into the workspace's launch record
(`launchArguments`, `launchExtras`). `stim revive` and every relaunch from the
record pass what the record holds, never the manifest of the moment, following
the LLP 0027 rule
[Stim runs only what it recorded](./0027-workspace-services.decision.md#stim-runs-only-what-it-recorded),
so the launch data needs no plugin code. A relaunch still loads plugin code:
an iOS revive, and an Android revive of a target the module builds, load the
plugin's module to describe the project before they relaunch. A plugin that
fails to load breaks `stim ios` too, and installed plugins are trusted.
A record with a malformed `launchArguments` or `launchExtras`, an extra name
included, is dropped like any other malformed record.

Maintainer decision: "Accept all (Recommended)", 2026-12-04
([comment](https://github.com/appandflow/stim/issues/6912#issuecomment-7423107837)),
answering, among the questions of the design on #6912, "Launch arguments as
manifest data with a Stim-computed `{devServerUrl}`?", whose recommendation
was "Yes, so relaunch needs no plugin code and a physical iPhone can get the
LAN URL later." That holds for the launch data only.

Maintainer decision: "use ur recs for all of them", 2026-12-07
([#6923](https://github.com/appandflow/stim/issues/6923)), keeping the module
load on revive rather than building the project from the launch record alone.

Choices of the pull request that added the fields, not the maintainer's
words:

- An empty string is a valid value, and `launch: {}` is a valid block.
- A hosted simulator launches through stim-server, which passes no
  arguments, so an iOS plugin that declares `arguments` refuses a hosted
  device the way a module whose `simulator` member reports a reason does: a
  named machine or `remote-only` refuses, and `auto` runs it on this Mac. A physical iPhone and
  the remote backend already refuse every plugin iOS run. An Android plugin
  target already runs only on the owned emulator, so nothing else needs a
  refusal there.
- `adb shell` joins its arguments into one command line for the device's
  `sh`, so each extra value is quoted for that shell.
- When no launcher activity resolves, the monkey fallback cannot pass
  extras, so a launch that declares extras fails with the names it could not
  pass instead of starting the app without them.
- `ProjectPluginIosTarget` is `Record<string, never> | { launch?: ... }`, a
  wider union in a type the plugin builds, which The gate counts as additive,
  so the field needs no new integer beyond 3.
- Revive carries the launch data when it relaunches an installed app. A
  plugin's launch record is a native-process launch, so revive relaunches the
  app only while it is installed and never reinstalls a cached plugin build.

## Project plugin dev server

Under `kinds.project` 3, `stimPlugin.project.devServer` declares the dev
server of a project type as manifest data: `command`, an argv under the
executable rules of a declared build command in which an argument that is
exactly `{root}` or `{port}` becomes the project root or the port; `env`, at
most 8 variables whose values may hold `{port}` and `{devServerUrl}`; and
`ready.path`, the path whose GET on `http://localhost:<port>` answers 2xx when
the server is ready. A 1 or 2 manifest that declares it is rejected, and so is
an unknown key inside it, with the `stim engine update` remedy. It is data and
not a module member because stimd starts and adopts dev servers, and
`stim status` and `stim stop` describe them, with no plugin code loaded.

- The selected plugin with `devServer` serves the `dev-server` operation, so
  `stim start` runs it. A user's `metro.command` setting still wins.
- stimd runs it as it runs `metro.command`, in the `command-child` mode: with
  no shell, in the project root, detached in its own process group, on the
  workspace's dev server port, stopped by signalling that group. The
  dev server's claim keeps the resolved argv, the environment variables and
  the probe, and the supervisor record keeps the probe (`probe: { path }`),
  so a restart, an adoption, `stim status` and `stim stop` read what Stim
  recorded, never the manifest of the moment. A restart on the same port
  after a failed health check runs the recorded command too. A supervisor
  record with no `probe` is a Metro record, probed with `/status`. A server
  on the port that Stim did not start is probed as Stim would start one: by
  `stim start`, `stim status` and a launch alike.
- `stim reload` and `--reset-cache` are Metro features and refuse for a
  plugin dev server, as does Windows, where `metro.command` refuses too. A
  bare `stim reload` still reloads the owned Chrome page when one runs.
- `targets.ios.launch.devServerArguments` (at most 16) and
  `targets.android.launch.devServerExtras` (at most 16, none also named in
  `extras`) follow the rules of `arguments` and `extras`, except that each
  `{devServerUrl}` becomes `http://localhost:<port>`. Either needs
  `devServer`. A Debug launch on an iOS simulator of this Mac, and a debug
  launch on an Android emulator, of a plugin with `devServer` ensures the dev
  server first, reverses its port with `adb reverse` on Android, and passes
  these after the static launch data. The launch record holds the resolved
  values and the dev server's port and probe (`devServer: { port, path }`,
  with no `path` when `metro.command` runs a Metro in the plugin's place),
  so a relaunch passes the URL it was given. A Release launch is the
  process launch it was.
- The launch is `true` when the app's process is alive and the dev server
  answers its probe, and `'unverified'` otherwise. Stim does not observe the
  app's request for its JavaScript.
- A hosted simulator cannot reach the dev server on this Mac, so a Debug
  launch of such a plugin refuses a hosted device, naming the dev server: a
  named machine or `remote-only` refuses, and `auto` runs it on this Mac. A
  Release launch on a hosted simulator keeps working.

Maintainer decision: "Accept all (Recommended)", 2026-12-04
([comment](https://github.com/appandflow/stim/issues/6912#issuecomment-7423107837)),
answering the questions of the
[design on #6912](https://github.com/appandflow/stim/issues/6912#issuecomment-7423038074)
(section 5.3), among them "Hosted simulators for a debug NitroUI build: refuse
in the first pass?", whose recommendation was "Yes, with a reason naming the
dev server. Release builds on hosted simulators keep working."

Choices of the pull request that added the block, not the maintainer's words:

- The `ready.path` limits: it starts with `/` and is at most 256 printable
  characters with no space.
- Port reclaim still probes a port with Metro's `/status`; a free-port check
  guards it, so a plugin dev server is never reclaimed by mistake.
- `stim revive` relaunches a plugin's debug launch from the record, as an
  installed native-process app, with the URL the record holds. On Android it
  applies `adb reverse` for the recorded port again, and on both platforms
  the relaunch is `true` only when the recorded dev server answers. It does
  not start the dev server again, so after an idle stop the relaunch is
  `'unverified'` and the app shows its own error until the next `stim ios`,
  `stim android` or `stim start`.
- Stim passes no host to the dev server. A server that listens on every
  interface, as NitroUI's does and as Metro's does by default, is reachable
  from the network the Mac is on; the plugin's command decides that.

## Project plugin device log errors

Under `kinds.project` 3, `stimPlugin.project.deviceLogErrors` declares which
lines of the app's device log are app errors: `patterns`, 1 to 8 regular
expressions of at most 256 characters each, and `level`, `"error"` (the
default) or `"fatal"`. A plugin app's runtime reports its errors only as
device console lines, which `stim logs --errors` and the launch result do not
read, so a broken app launched as `OK`. It is data and not a module member
because stimd writes the device log with no plugin code loaded.

- When stimd opens a device log stream for a workspace, it reads the
  patterns of the plugin that serves the folder on that platform. Each line
  whose message matches one is written with `event: "app_error"` and the
  declared level, or at `fatal` when the line already was. A manifest edit
  applies to the next stream stimd opens. The streams of simulators, emulators and Android devices are tagged; the
  console of a physical iPhone and a hosted device's log are not. A pattern
  is tested on the first 1024 characters of a message, in the logs worker
  every workspace shares, with no deadline: Stim trusts a plugin it loads,
  and a pattern with a nested quantifier can stall every workspace's device
  log, so the plugin's author keeps patterns linear.
- `stim logs --errors` includes these records, as it includes native crashes.
  Other device error-level lines stay out.
- A verified plugin launch prints each `app_error` record of the launch, leaves
  it out of the general device record count, and ends in a warning, as a
  React Native launch with a JavaScript error does. `launched` stays `true`,
  and the launch does not wait for these records: it reads those written by
  the time it verified the process. Whether it should wait is not decided.
- A 1 or 2 manifest that declares the block is rejected. An unknown key inside
  it is rejected with the `stim engine update` remedy. An older engine, which
  does not know the key, rejects a 3 manifest that holds it the same way, so a
  plugin release that adds patterns needs a Stim that knows them.

Maintainer decision: "Manifest error pattern (Recommended)", 2026-12-08
([comment](https://github.com/appandflow/stim/issues/7067#issuecomment-7525713923)).

Choices of the pull request that added the block, not the maintainer's words:

- The shape (`patterns` and `level`), the limits, and the event name
  `app_error`.
- NitroUI declares `NitroUI Renderer (Caught )?Error:`, the prefix its renderer
  logs for an error that reaches the root. Godot and Exact declare nothing:
  their manifests speak `kinds.project` 2, which cannot hold the block, and
  no error line of either has been captured from a real run to match.

## Project plugin build cache

A module's `ios` and `android` may give `cache(input)`, called with the
object `build` receives, which returns a `ProjectPluginCachePlan`: the inputs
of the build, each a file or folder under a logical name (`inputs`, 1 to
256), folders the walk skips (`excluded`, up to 16), values that change the
build and are not files (`parameters`, plain JSON values of at most 16 KB;
a value JSON would change, such as a Map or a Date, builds uncached), the names of
environment variables the build reads (`environment`, up to 32), and whether
the built app is the same wherever the project folder is (`relocatable`).
`{ ineligible }` declines the cache for that build. A module with no `cache`
member is not cached, as before. Stim walks and hashes the inputs with the
declared-inputs walk the native Xcode and Gradle builds use, then keys the
app with the shared `buildCacheKey` and stores it in the same local build
cache, through the same lifecycle: lookup, build, the check after the build,
store, and the miss explanation.

- A plugin's own declared inputs are never the whole key. Stim adds a schema
  tag for plugin keys (`stim-plugin-cache-v1` on iOS, `stim-plugin-cache-v2` on Android), the plugin's package, version
  and lockfile integrity from its install record, the project type id, the
  build's own selectors, the toolchain rows (on iOS the Xcode, SDK, Swift,
  clang and developer folder identity of the native Xcode build; on Android
  the JDK `release` file, the SDK package versions, the Gradle user files,
  the debug keystores and the JVM option variables of the native Gradle
  build), the values of the `environment` names with each whole path of the
  project root replaced by a marker no value holds, and, unless
  `relocatable` is true, a digest of the project root's real path.
- A `gitVisible` input hashes only the files git lists in the project's
  repository (tracked, and untracked but not ignored), as the native Xcode
  build hashes its repository. A git-visible input outside the repository,
  or one in which git lists no file, the repository root included, builds
  uncached.
- Every fault builds uncached, and the miss line names the reason: a throw,
  the member limit, a plan of the wrong shape, `{ ineligible }`, a missing
  input that is not `optional`, a name that is not plain segments, two names
  where one is a segment prefix of the other, and a walk that fails (a link
  into an excluded folder, a cycle, a special file, a git-visible input
  Stim cannot resolve). Each `cache` call runs in a worker of its own: Stim
  loads the module and runs `createProjectPlugin` again for it, the call
  shares no state with `build`, and its limit ends that worker and its
  `host.exec` children, so even a call that never yields leaves the build
  running. A `cache` that is not a function is a fault of that call, not of
  the module. A child Stim cannot prove stopped still fails the operation.
  Other members still refuse the operation on the same faults.
- After a build it did not find, Stim calls `cache` again and hashes again,
  and stores the app only when both hashes are equal; otherwise a `cache`
  line names the input, parameter or Stim row that changed. The app is installed either way.
- A plugin loaded from a directory is never cached, since it has no version
  or integrity to key its own code by.
- The cached app stays on this machine: no cache provider is loaded, stores
  or serves it, and neither a build machine's artifact cache nor a peer is
  asked for it. A plugin
  build placed on a build machine is still installed with no cache store.
- `stim ios --plan` and `stim android --plan` compute no plugin key; their
  miss reason says that the plan does not look up plugin builds.

Maintainer decision: "Accept all (Recommended)", 2026-12-04
([comment](https://github.com/appandflow/stim/issues/6912#issuecomment-7423107837)),
accepting as written these recommendations of the design's
[questions](https://github.com/appandflow/stim/issues/6912#issuecomment-7423038074):
Q5, "Cache only for plugins installed with `stim plugin add`?" Yes. "A
directory plugin has no version or integrity to put in the key." Q6, "When
the `cache` member throws, times out or returns a wrong shape: build uncached
with the reason, or refuse the operation like other members?" "Build
uncached. A cache fault should cost time, not the run." Q8, "NitroUI release
builds uncached in the first pass?" Yes. Q9, "May a plugin's cached app go to
the remote cache provider and the offload artifact cache?" "Later, after
`relocatable` has been true for NitroUI in real use." Q27, "State a limit per
member in its type instead of one 30-second limit for all?" "Yes, starting
with the members the NitroUI stack adds." The `cache` member's type states
its limit.

Maintainer decision: "Reuse across worktrees (Recommended)", 2026-12-04
([comment](https://github.com/appandflow/stim/issues/6912#issuecomment-7423107837)),
answering Q7, "Keys scoped to the project root unless the plugin declares
`relocatable: true`?" The same comment adds: "NitroUI declares
`relocatable: true` from the first pass."

Choices of the pull request that added the member, not the maintainer's
words: the limits on the plan, the name rule, the worker of its own for each
`cache` call, the Stim parameters beyond
those the design listed (the build's selectors and, on Android, the Gradle
user files, debug keystores and JVM option variables), the `--plan` reason,
and building with no cache when the toolchain identity cannot be read.

NitroUI's plan keys its native folder and `app.json` `modules` folders with
their gitignored entries, less the outputs builds write there, and keys
`Package.resolved` by its pins alone, with the SwiftPM configuration files of
`project.xcworkspace` keyed by digest and the rest of it left out:

- SwiftPM's `originHash` covers the package references, which hold each
  checkout's local package paths, so the whole file differs between
  worktrees and the key never matched across them. The pins, each package's
  identity and resolved state, are the same. The SwiftPM registry and
  mirror configuration can change what a pin resolves to, so their digests
  stay in the key. The workspace files Xcode writes when the project is opened
  do not change the build, and would keep a fresh worktree from matching.
- A gitignored file the Debug build reads, such as a secrets `xcconfig` or
  `google-services.json`, changes the app, so it is keyed. The plugin lists
  ignored entries with `git status --ignored=matching`, which names an ignored
  folder once, and drops those under an output name (`build`, `.build`,
  `.cxx`, `.gradle`, `.kotlin`, `.swiftpm`, `xcuserdata`, `DerivedData`,
  `.idea`, `node_modules`, `.DS_Store`) or `nitrogen/generated`, since builds
  and `nitro-ui prepare` rewrite them, and editor backup and swap files. Inside an ignored folder those outputs
  are excluded, and a module folder git ignores whole is keyed by its ignored
  entry alone. A git that `GIT_DIR` or a related variable points elsewhere
  builds uncached, since the plugin cannot unset it for its own `git`.
- An absent `Package.resolved` keys as no pins, distinct from a file with
  pins, so a fresh resolution is never served an app built with other
  versions. An app that does not commit the file builds once in each new
  worktree.

Maintainer decision: "Ok", 2026-12-08
([comment](https://github.com/appandflow/stim/issues/6933#issuecomment-7520042365)),
choosing to key the NitroUI build on the resolved Swift package pins
(package and version) only, not the whole `Package.resolved` file, and to fix
the listed gaps where the key misses real inputs in the same pass. Choices of
the pull request that implemented it, not the maintainer's words: the list of
output names, one input for each gitignored entry, keying an absent file as no
pins, keying the pin's whole resolved state, keying the SwiftPM configuration
files by digest and leaving the rest of `project.xcworkspace` out, skipping
editor backup and swap files, and building uncached when a gitignored path has a name the plan
cannot carry, when there are more ignored entries or outputs in them than the
plan holds, when the native project is outside the app folder, or when git is
redirected.

## Project plugin output members

The object `createProjectPlugin(host)` returns may also give two members for
the output folders its manifest declares: `outputUse(dir)`, the last use of
each Cargo profile in `dir` read from the project's own records, and
`cleanOutput(dir, { dryRun })`, the project's own cleaner. They are what the
built-in Exact integration gave core, and what the `exact` plugin's
module now gives: Exact's ledger and Exact's `sweep.mjs clean`
([LLP 0005](./0005-cargo-target.decision.md#exact-apps-clean-through-exact)).
The `godot` plugin's module gives `cleanOutput` alone, for `.godot`
([LLP 0005](./0005-cargo-target.decision.md#godot-projects-clean-through-the-godot-plugin)).

Maintainer decision: "I think i am actually fine with machine wide processes
loading plugins, lets avoid when we can, but i don't want to keep stuff in
core from plugins", 2026-11-28
([comment](https://github.com/appandflow/stim/issues/6599#issuecomment-7247747494)).

Maintainer decision: "Accept all", 2026-11-28
([comment](https://github.com/appandflow/stim/issues/6599#issuecomment-7248276376)),
which accepted D9 as shown: "A disk-space request from another project's
build may lead stimd to load a plugin".

- Only a plugin `plugins` names, with no problem, whose manifest declares
  `outputs` and a `module`, with or without `targets.ios`, has members. A plugin
  of this repository that is not installed is data only, as in Project plugin
  manifest data.
- Stim loads the module only when a cleanup pass reaches a folder that plugin
  claims, and never before: `outputUse` for a `target/` that holds one of its
  outputs' `useRecord`, and `cleanOutput` for the whole delete of its declared
  output beside its project, after Stim's own checks (no recent use, no
  process in the app), a dry run first, and, for a folder no known plugin's
  row claims, only when that plugin is the one that serves the project
  (Project plugin detection); otherwise the folder stays whole. A pass that
  meets no such folder loads nothing. A whole delete that dates no other use
  (the idle stage, `stim gc`'s lightening, Desktop's clear item) still reads
  the records of a `target/` that holds them, and keeps it unless `outputUse`
  succeeds and dates every use more than a day back. For a plugin added with
  `stim plugin add`, the records of the project beside the `target/`, whose
  `cleanOutput` the delete goes to, are left to that cleaner, which judges
  each unit by them, as Exact's cleaner did before Exact moved into its
  plugin; a plugin named by its directory keeps the rule above. Limiting this
  to shipped plugins was a choice of the pull request for
  [#6738](https://github.com/appandflow/stim/issues/6738); the pull request
  for [#6863](https://github.com/appandflow/stim/issues/6863) extends it to
  every install (Plugins installed from npm). The passes are stimd's
  maintenance lane, idle stage, dormant reduction and pressure ladder,
  including the ladder a build headroom request from any project starts, and
  `stim gc`, whose report mode dates targets in its own process. No other
  command reaches them.
- Never in a built-in project folder: Stim does not load the module when the
  folder holding the output folder is one, or cannot be read to tell.
- Each call starts a fresh worker and ends it after. Startup and `outputUse`
  have the 30-second limits. Each `cleanOutput` call, dry run and clean alike,
  has 240 seconds: the 60 the built-in Exact cleaner gave `bun exact.mjs help`
  plus the 180 it gave `sweep.mjs clean`, so cleaning through a plugin is
  never cut shorter than through the built-in was. The `exact` plugin gives
  its two commands 60 and 170 seconds inside that limit. The worker
  gets the same environment without
  `STIM_ACCESS_TICKET`. The host's `root` is the folder holding the output
  folder, its `signal` is the pass's, and its `exec` runs in `root` under the
  environment of the Stim process running the pass, drained when the worker
  ends.
- A failure keeps the folder: a module that does not load, lacks the member,
  throws, runs past its limit or returns the wrong shape. For `outputUse` the
  trims and the whole delete keep the `target/` with the reason. For a dry run
  of `cleanOutput` the whole delete keeps it, and does not ask again for a
  day, as for Exact. A failed clean after a dry run fails the action, since
  what it removed is not known, as Exact's does.
- Choices of the pull request for
  [#6768](https://github.com/appandflow/stim/issues/6768), not the
  maintainer's words: loading the members only for a plugin `plugins` names
  (the coordinator's choice under the two decisions above, recorded on
  [#6599](https://github.com/appandflow/stim/issues/6599#issuecomment-7296167367));
  the member names and shapes; dating a `target/` that holds the record with
  no project beside it, as Exact's ledger dates a shared `target/` today (such
  a `target/` then goes to Stim's remover, record included, unless the record
  is among the output's `ownedEntries` or `keptFiles`, as Exact's ledger is); a
  fresh worker per call rather than one per pass; the host bound to the
  folder holding the output folder; reading the records in a whole delete that
  dates no other use, with a day as the window; a default reason when
  `outputUse` gives an empty `recent`; and the `cleanOutput` limit, the sum of
  the built-in Exact cleaner's two limits (the coordinator's choices, for
  parity and safety).

A third optional member, `linkedOutputs()`, names the source checkout outside
the project that its builds use and the build output they leave there:
`{ checkout, dirs }`, with an absolute `checkout` and `dirs` relative to it, or
`{ unknown }` with the reason. A module without it links to none. The dormant
reduction asks each registered project of the plugin, and only when one of them
is idle; what it then deletes is in
[LLP 0002](./0002-cleanup-never-deletes.decision.md#build-output-in-a-checkout-apps-link-to).
A failed call, or an answer with a relative `checkout` or a folder outside it,
counts as `unknown`: the project then counts as linking to every checkout that
plugin's projects link to. A `checkout` that does not exist counts as no link.
It has the 30-second limits, and its host is bound to the project.

The `exact` plugin reads the default path in `exact.mjs` without running it, and
looks from the main checkout when a linked worktree's relative path leads
nowhere, as the launcher does. A checkout set only through `EXACT` or `EXACT2`
in a shell is not seen. The member and its shape are choices of the pull request
for [#7660](https://github.com/appandflow/stim/issues/7660), not the
maintainer's words.

## Exact is a plugin

Stim bundles no Exact integration. Exact apps are served by the npm package
`@stim-cli/plugin-exact` (short name `exact`), from the workspace package
`packages/plugin-exact`, installed with `stim plugin add` like any plugin. Its manifest declares the markers `exact.mjs` and `app.json`,
`targets.ios`, the `target/` output, the `~/.cache/exact` cache and an iOS
headroom of 20 GB; its module gives every `ProjectPluginIos` member, `buildTool`
(`exact.mjs`), `ios.offload`, coded doctor findings (`exact-tools`),
`outputUse` and `cleanOutput`, so the plugin does everything the built-in did.
The module's optional `ios.compilerCache: 'sccache'` opts its build into
Stim's Rust compiler cache. Stim handles process startup, cache ownership and
host-local lookup after placement. An older host ignores the opt-in.
An Exact folder is no longer a built-in project folder.

Maintainer decision: "Move in one step", 2026-11-30
([comment](https://github.com/appandflow/stim/issues/6599#issuecomment-7295635883)).

Maintainer decision: "exact support was kind of unofficial / unstable so fine to break it, as it will require installing the plugin now", 2026-11-30
([comment](https://github.com/appandflow/stim/issues/6599#issuecomment-7295643164)).

Maintainer decision: "I would really prefer to get feature parity tho before
removing and release exact as plugin", 2026-11-30
([comment](https://github.com/appandflow/stim/issues/6599#issuecomment-7295818565)).

Maintainer decision: "Real runs on move branch", 2026-11-30
([comment](https://github.com/appandflow/stim/issues/6599#issuecomment-7296167367)),
answering how parity is shown before the move merges: each prerequisite
feature with sample plugins, then the move run on a real Exact app against a
baseline from `main`.

Choices of the pull request for
[#6738](https://github.com/appandflow/stim/issues/6738), not the maintainer's
words: React Native's "not a React Native or
Expo app" refusal gives way to the command that turns on a shipped plugin
that is off, when the folder holds that plugin's markers; an Exact folder
keeps the fixed build-output rules (LLP 0004, Plugin folders get only their
declared build output); a build machine that lacks Exact's toolchain is named
`Exact's` in the remedy from the shipped manifest; the module's doctor
runs its two tool probes at once, each within 20 seconds, to fit the
30-second member limit; and the module's offload plan keeps its own copy of
the names a build machine keeps at the top of a build area
(`job/offload/worker.ts`), so an app whose exact2 path lands on one builds on
the client as before. A plugin cannot import Stim at runtime, so nothing ties
the two lists together; a new area entry needs the copy updated.

## Plugins in this repository are TypeScript

Each `packages/plugin-*` package writes its module in TypeScript under
`src/`, typed against `stim/plugin`, and `scripts/plugin-build.mjs` compiles
it with tsdown to `dist/`, one ES module per source file. The manifest's
`module` names the built entry, `dist/<name>.mjs` from `src/<name>.ts`, and
the package's `files` list the built files, so the tarball holds no source
or test. Stim's loader, its workers and build machines import that built file
as before. A manifest that names no module builds nothing.

Maintainer decision: "can we make plugins in TS instead", 2026-12-04
([#6919](https://github.com/appandflow/stim/issues/6919)).

Choices of the pull request for
[#6919](https://github.com/appandflow/stim/issues/6919), not the maintainer's
words: the module is compiled rather than loaded as `.ts`, because Node
refuses to strip types under `node_modules`, where `stim plugin add` installs
plugins, and Node 22.12, Stim's floor, does not strip types by default; the
workspace build builds the plugins, so every CI lane that builds before its
tests loads the built files; the Release workflow builds and packs a plugin
in a `plugin-pack` job without publishing access, and `plugin-publish`, which
holds the npm OIDC token, publishes that tarball without running the build
toolchain; a plugin's own tests import its built
`dist/` files and take their types from `src/`.

## Plugins installed from npm

`stim plugin add <package>[@<version>]` installs a project plugin from npm into
`$STIM_HOME/plugins/<package with / as +>@<version>/`, a folder Stim owns: a
`package.json` Stim writes, npm's lockfile, the package under
`node_modules`, and `install.json` with the package, version, the lockfile's
integrity for the package and the install time. It runs one
`npm install <package>@<version>` in a staging folder, with the Node beside
Stim and the user's own npm configuration (registry, scopes, proxy, auth).
Stim passes only the flags its checks depend on: `--ignore-scripts
--omit=dev --save=true --save-exact`, local mode (`--global=false
--location=project`) and `--package-lock=true`, since `install.json` reads
the lockfile, which npm does not write under `save=false`. Trust in
npm, its registry and the packages it resolves is npm's: Stim does not audit
signatures, pin a registry, or refuse git, URL or alias dependencies.

Before an install is placed, its package's `package.json` must be the package
asked for, at an exact version the lockfile holds, and a project plugin this
Stim accepts, with any iOS module the manifest names inside the package.
A folder under `$STIM_HOME/plugins` is an install only when its
`install.json` records the package and version its name holds. Stim never
deletes or replaces any other folder there, such as a plugin directory a user
keeps under that name; `add` refuses when one holds the install's name.
A checked install is made read-only and renamed into place under the
`plugins.lock` claim in `$STIM_HOME`, which serialises add, remove and update
and sweeps staging folders a killed run left. A pin moves only when the
project plugin resolver, run on the list before and after the change, rejects
neither the new entry nor any entry it accepted before, such as one whose
project id the new version would take; otherwise the pin and the installed
version stay and the command says why. Adding the version already installed
keeps the working folder.

- `add` refuses a short name such as `godot` and prints the full package
  name. It writes `"<package>@<version>"` into `plugins`, in place of an entry
  that already names the package by any form, and removes the package's other
  install, so a machine holds one version per package.
- An entry is a directory, `<package>@<version>`, `<package>`, or a short
  name: the package name without `@stim-cli/plugin-`, or the whole name of
  another package. The last two name the installed version, the newest by
  semver when a failed run left two. An entry with no install is
  a rejected entry whose problem names the `stim plugin add` command with the
  full package. An entry that names a known plugin and has no usable install
  still holds that plugin's project id against other packages and
  directories, so a later one declaring the same id stays rejected, as it was
  while Stim shipped the plugin, and `stim plugin add` can then replace the
  entry. A later usable entry of the same package takes the id, so a stale pin
  never blocks a working install. A short name maps to a package through `known-plugins.ts`;
  one that names no plugin there is rejected with the advice to add the
  plugin by its full npm package name, never `stim plugin add` of an
  unscoped package of that name.
- `update` moves each installed package, or the named one, to npm's `latest`,
  even when that is older than the installed or pinned version.
  When that version speaks a project integer this Stim does not, the installed
  version stays and the result says to run `stim engine update`. Any other
  refusal for one install also keeps it, and `update` goes on with the rest.
- `remove` takes any form, deletes the matching installs and takes the
  entries that name the package out of `plugins`; with `@<version>` it
  takes that pinned entry, that install, and the unpinned entries that
  resolved to it.
- Doctor reports an entry with no usable install (missing, or a record,
  lockfile or manifest that disagrees with its folder) as `plugin-ref` with
  the reinstall command, and an install no entry names as `plugin-install`.
  Doctor never deletes an install.
- Any package name may be added, and every package `add` installed gets the
  same features:
  finding codes, top-level doctor codes, the cleaner's bypass of the use
  dating, and the remedies that name `stim engine update` or
  `stim plugin update` and `remove` instead of a folder. A plugin loaded
  from a directory gets none of them. One predicate,
  `isStimInstalled`, decides this everywhere. Trust does not depend on the
  `@stim-cli/` scope or on registry signatures, since the install is a plain
  `npm install` under the user's own npm configuration.
- `known-plugins.ts` holds, for each `packages/plugin-*` package, its
  package name, short name, title, markers and declared outputs, which Stim
  uses while that plugin is not installed: discovery, the scan rules, the
  `pluginOnlyReads` of the build-output passes, the not-installed refusal,
  the Cargo keep-whole of Project plugin manifest data, and the short name to
  package mapping of `add` and `plugins` entries. A test compares the table
  with every `packages/plugin-*/package.json`.
- An added plugin builds on a build machine whose owner added the same
  package, version and integrity there
  ([LLP 0009](./0009-build-offload.decision.md#plugin-builds)); a machine
  without it is skipped with `stim plugin add <package>@<version>`, and the
  job never runs npm.
- A known plugin's row in `known-plugins.ts` is a floor that every install
  adds to and none removes. Only that package, installed by Stim, takes over
  cleaning the row's outputs through its members; a directory naming the
  package, an install whose manifest omits the outputs, or another package
  declaring the same folder leaves them kept whole.
- A folder of a known plugin that no accepted entry turns on refuses with
  `stim plugin add <package>`. When an entry names that package but is
  rejected, the refusal gives the entry's problem and its fix instead:
  `stim engine update` for a manifest a newer Stim may accept (a newer
  project integer, target or field), a fix of the plugin at its directory for
  a directory entry, and `stim plugin add <package>@<version>` for a pinned
  entry with no install or a damaged install.

Maintainer decision: "lets cancel release and can we first make plugins only installed via npm and not included in stim package", 2026-12-01
([comment](https://github.com/appandflow/stim/issues/6599#issuecomment-7319075520)).
The pull request for [#6873](https://github.com/appandflow/stim/issues/6873)
removed the shipped copies.

Maintainer decision: "lets not support short names for installs I dont like it, for other places once plugin is installed its fine", 2026-12-01
([comment](https://github.com/appandflow/stim/issues/6599#issuecomment-7319075520)).

Maintainer decision: "Go with all four", 2026-12-01
([comment](https://github.com/appandflow/stim/issues/6599#issuecomment-7321661814)),
which chose a folder Stim owns under `~/.stim/plugins`, recorded with package
and version in `plugins`, plus `stim plugin remove|update`.

Maintainer decision: "package@version, pin allowed", 2026-12-01
([comment](https://github.com/appandflow/stim/issues/6599#issuecomment-7322769394)).

Maintainer decision: "Any package, all features", 2026-12-01
([comment](https://github.com/appandflow/stim/issues/6599#issuecomment-7322769394)).

Maintainer decision: "Keep current, explain", 2026-12-01
([comment](https://github.com/appandflow/stim/issues/6599#issuecomment-7322769394)).

Maintainer decision: "what are concerns? If npm is unsafe then its not really our problem no?", 2026-12-02
([comment](https://github.com/appandflow/stim/pull/6843#issuecomment-7365845784)).

Maintainer decision: "can we just use npm install", 2026-12-02
([comment](https://github.com/appandflow/stim/pull/6843#issuecomment-7365845784)).
These two supersede the earlier choices of this pull request to isolate npm
from user configuration, pin the public registry, refuse git and URL
dependencies and foreign `resolved` entries, and check registry signatures.

Maintainer decision on `update` following `latest`, downgrades and pinned
entries included: "Keep as is", 2026-12-02 ([comment](https://github.com/appandflow/stim/pull/6843#issuecomment-7365845784)).

Choices of the pull request for
[#6831](https://github.com/appandflow/stim/issues/6831), not the maintainer's
words: the folder layout and `install.json` fields; one version per package
(a coordinator choice on #6599); refusing a short name only for the plugins
this Stim ships, since no other table of short names exists yet; the exact
version form only, no ranges or tags; `update` following `latest` only;
`list` reading no registry, so it shows the install facts but no available
version; the `plugin-install` finding code; the `STIM_PLUGIN_REFUSED` refusal
code; and running npm through Stim's exec wrapper with `npmEnv` rather than
the server's `release-install` runner, which spawns children itself.

Choices of the pull request for
[#6863](https://github.com/appandflow/stim/issues/6863), not the maintainer's
words: the predicate's name and its reading of `source !== 'directory'`; the
table's rows as a floor that only the same package installed by Stim cleans
through, the coordinator's; the `caches` and
`headroomGb` of a plugin that is not installed are no longer read; the short-name refusal of `add`, which the
choices for #6831 limited to the shipped plugins, now reading the
`known-plugins.ts` table; an unpinned unscoped package with no install
getting the same advice as an unknown short name, since the two read alike;
and the refusal and remedy wording.

Choices of the pull request for
[#6873](https://github.com/appandflow/stim/issues/6873), not the maintainer's
words: a short name or package with no install is refused with the
`stim plugin add` command rather than read from any copy Stim holds, which
the decision "once plugin is installed its fine" above allows; a build
machine refuses a plugin build request without an integrity, since only a
client built before #6871 sends one and that client's own build runs the job
([LLP 0009](./0009-build-offload.decision.md#plugin-builds)); a known plugin's
entry with no install keeping its project id; `stim plugin add` writing
`<package>@<version>` for known plugins too, per "package@version, pin
allowed" above, with the short name documented as the form both this and
older releases read; and the engine
store no longer recomputes a plugin digest when it seals a build, since
2.2.0 and 2.3.0 builds check their own in their self-test.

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
- In the experimental `project` kind, a member of an object a plugin builds
  that becomes optional, with nothing else on its line changed, is additive:
  a plugin that still supplies it keeps working. The gate reads declarations
  only, so a pull request that makes a `project` member optional must also
  give Stim a runtime default for it. The reverse, the same change in a type
  Stim hands a plugin, in any other kind or in the `stim` report, breaks.
  This exception and its scope are a choice of the pull request for #6717.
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
