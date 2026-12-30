---
title: Programmatic API
description: 'Drive Stim from your own scripts and tools, and write or test plugins'
---

import StimTabs from '@site/src/components/StimTabs';
import PromptBox from '@site/src/components/PromptBox';

The `stim` package exports a typed API for scripts, test runners and tools that
want Stim's build, run, logs and cleanup without shelling out to the CLI. It
runs the same operations, with the same safety checks, as the commands.

<PromptBox
title="Script a run"
response={`Added scripts/run-ios.ts: it builds and launches the app with createStim, prints errors from diagnostics, and always calls stop().`}

>

{`Write a Node script that uses createStim from the stim package to run this app on iOS, print the app errors, and always stop the workspace at the end. Read stim guide api first.`}
</PromptBox>

## Install

```bash
npm install --save-dev stim
```

Node 22.12 or later is required. The package also installs the `stim`
executable. Command examples use `stim`; replace it with `npx stim` when it is
not installed globally.

## Example

```ts
import { createStim } from 'stim';

const stim = createStim({
  projectRoot: process.cwd(),
  onProgress: ({ message }) => process.stderr.write(message),
});

try {
  const result = await stim.run({ platform: 'ios' });
  console.log(result.facts.udid);
} finally {
  try {
    const diagnostics = await stim.diagnostics({ errorsOnly: true });
    console.log(diagnostics.directory, diagnostics.records);
  } finally {
    const cleanup = await stim.stop();
    if (!cleanup.ok) throw new Error(cleanup.summary);
  }
}
```

Always call `stop()` in cleanup, even when `run()` failed partway, and check
`ok`: a refused teardown is not a successful cleanup. Failures reject with
`StimError`, which carries `code`, `message`, `remedy` and `details`.

## What it covers

The client has `build`, `run`, `start`, `reload`, `stop`, `plan`,
`addWorktree`, `warmWorktree`, `removeWorktree`, `diagnostics`, `doctor`, `previewGarbage`,
`collectGarbage`, settings, stats and logs. Every method accepts an
`AbortSignal`.

- `build()` only compiles, or restores from the cache. It never boots a device.
- `addWorktree({ path, branch, commitish })` creates a linked worktree with
  the path, branch and commit of `git worktree add` and warms it, like `stim worktree add`.
  It returns the new worktree's `path`.
- `removeWorktree({ force: true })` discards uncommitted work, like
  `stim worktree remove --force`.
- `collectGarbage()` deletes what `stim gc` deletes. Call `previewGarbage()`
  first to see the list.

The public entry points are `stim`, `stim/plugin`, `stim/ci`,
`stim/ci/artifacts` and `stim/cache-manifest`. `stim/internal/*` and members
marked `@internal` serve Stim Desktop and stim-server and can change in any
release. Until 2026-12-12, the option names used in the 2.0 prereleases
(`buildCache`, `wait`, `errors`, `gc()`) refuse with `STIM_BAD_ARG` and name
their replacement.

The TypeScript declarations in the package are the full reference, and
`stim guide api` gives your agent the version-matched contract. For CI, use
`buildCI` and `runCI` from `stim/ci` (see [Continuous integration](./ci.md)).

## Plugins

A plugin is a package that implements a plugin kind: `cache-provider`,
`transport`, `agent-driver` or `project`. A project selects a cache provider
with the `cache.provider` setting, and a machine lists project plugins in the
`plugins` setting. Stim bundles the `local` and `tailscale` transports and the
`agent-device` agent driver; other transports and drivers are not loaded yet.
The `godot`, `exact` and `nitro-ui` project plugins are npm packages that
`stim plugin add` installs; they do not ship inside `stim`.
Only the `cache-provider` contract is stable in 2.x; the other kinds are
experimental, and their contracts may change in a minor release.

A plugin declares its kinds in `package.json` and imports only types from
`stim/plugin`:

```json
{
  "name": "my-transport",
  "type": "module",
  "main": "index.mjs",
  "stimPlugin": { "kinds": { "transport": 1 } }
}
```

List what Stim loads, and why it rejects one:

<StimTabs code="stim plugin list" />

Run a plugin's contract kit:

<StimTabs code="stim plugin test ." />

:::warning[Test only a plugin you trust]

`stim plugin test` runs the plugin's code as your user, with access to your
files, the network and other processes. It is not a sandbox.

:::

A cache provider is tested in its own test suite with
`runCacheProviderContract` from `stim/plugin`. The exports each kind needs are
in `stim guide api`.

### Project types from a plugin

A `project` plugin teaches Stim to recognise a project type it does not
bundle, such as a Godot game. Its `package.json` names the type and the files
that mark a project root, and can declare the commands that build the project
for Android and macOS. A plugin that also builds for iOS, or gives a doctor or
a cleaner of its own, ships a module that Stim imports only in a project of
that type.

```json
{
  "name": "my-engine-plugin",
  "stimPlugin": {
    "kinds": { "project": 1 },
    "project": { "id": "my-engine", "name": "My Engine", "markers": ["engine.cfg"] }
  }
}
```

The machine setting `plugins` turns project plugins on. An entry is a plugin
installed from npm or a plugin directory by absolute path. A plugin's package name, such as `@stim-cli/plugin-godot`, is its id, and
the name after `@stim-cli/plugin-`, `godot`, is its short form; either names
the plugin. `stim plugin add` installs a package from npm and writes
`<package>@<version>` into the list:

<StimTabs code="stim plugin add @stim-cli/plugin-godot" />

It takes the full package name, optionally with `@<version>` to pin one, and
refuses a short name. It runs `npm install` with install scripts off and your
own npm configuration, so a private registry or proxy set there applies. A
package that is not a project plugin Stim accepts installs nothing. The install
lives in `~/.stim/plugins/`, read-only, one version per package.
`stim plugin update` moves installs to the latest version, and keeps the
installed one when the latest needs a newer Stim, saying to run
`stim engine update`. `stim plugin remove` deletes an install and its entry.
A plugin directory is named by its path:

<StimTabs code={`stim settings set plugins '["godot", "~/src/my-engine-plugin"]' --scope machine`} />

The setting is a list: read it first with `stim settings get plugins` and
write the whole list back to keep the entries already there. Naming a plugin
twice, in either form, rejects the second entry. A package or short name with
no install is written anyway and reported as rejected by `stim plugin list`
and `stim doctor`, with the `stim plugin add` command, as is a directory whose
manifest Stim does not accept.

A folder that holds every marker as a file is then a project root of that
type:

- `stim worktree add` and `stim worktree warm` register it like any project,
  and `stim status` names the type.
- Without `targets` it has no platform. `stim ios`, `stim android`,
  `stim macos` and `stim start` refuse with `STIM_NO_PROJECT` and name the
  type; build and run the project with its own tools. `stim web` still opens a
  `web.url` you configure.
- A folder that is also an app Stim builds keeps its build and run.

#### An Android build

`targets.android` declares the one build Stim runs for the type. This is the
Godot plugin's Android target:

```json
"project": {
  "id": "godot",
  "name": "Godot",
  "markers": ["project.godot"],
  "targets": {
    "android": {
      "build": {
        "debug": ["godot", "--headless", "--path", "{root}", "--export-debug", "Android", "{output}"],
        "release": ["godot", "--headless", "--path", "{root}", "--export-release", "Android", "{output}"],
        "output": "apk"
      }
    }
  }
}
```

`stim android` in such a project runs the `debug` list, takes the APK the
command wrote, installs it on the workspace's own emulator and launches it as
a native process with no Metro. `stim android --variant release` runs the
`release` list when the plugin declares one.

- Each list is the executable and its arguments. Stim runs it in the project
  root as written, with no shell.
- The executable is an absolute path or a bare command name that Stim finds
  on `PATH`. A relative path rejects the manifest, so the program comes from
  the project folder only if your own `PATH` names that folder. A project
  still chooses the variant with its `android.variant` setting, and the
  program reads the project's files.
- On Windows the file Stim finds must be a `.exe`. A script, a `.cmd` or a
  `.bat` file fails the build: each starts through an interpreter or `cmd.exe`
  that looks in the project folder first.
- An argument that is exactly `{root}` becomes the project root, and one that
  is exactly `{output}` becomes a file in Stim's state for the workspace, not
  in the project. `{output}` appears exactly once, and no other argument
  contains a `{name}`.
- The command writes one signed, standalone APK there. Stim reads the package
  name from the APK.
- The build is not cached, since only a module's cache plan keys a plugin
  build, and never runs on a build machine, and a physical or hosted device
  refuses. `stim ios` and `stim start` still refuse, and so does `stim macos`
  without a macOS target.
- The executable needs whatever it builds with on the machine: for
  Godot, the export templates of its version and the Android SDK path and
  keystore in its editor settings. A Godot export also writes `.import` and
  `.uid` files next to new assets in the project.
- A target or field this Stim does not know rejects the manifest.

#### A macOS build

A manifest that declares `kinds.project` 2 can add `targets.macos`, the same
command shape writing an app bundle. `@stim-cli/plugin-godot` 1.1.0 and later declare:

```json
"macos": {
  "build": {
    "debug": ["godot", "--headless", "--path", "{root}", "--export-debug", "macOS", "{output}"],
    "release": ["godot", "--headless", "--path", "{root}", "--export-release", "macOS", "{output}"],
    "output": "app"
  },
  "resources": {
    "override.cfg": "[application]\nconfig/use_custom_user_dir=true\nconfig/custom_user_dir_name=\"{bundleId}\"\n"
  }
}
```

`stim macos` in such a project runs the `debug` list with `{output}` set to a
path ending in `.app`, in an empty folder of Stim's state for the workspace.
It takes the bundle the command wrote, gives it the workspace's own bundle id
and name as it does for a Swift package, signs it ad hoc with the
entitlements and hardened runtime the export signed it with, and launches it.
`stim logs` shows the app's output and `stim stop` ends it.

- The executable rules are the Android ones above.
- The bundle names its `CFBundleIdentifier` and a `CFBundleExecutable` in
  `Contents/MacOS`. A bundle that is a symbolic link, or that holds one
  resolving outside it or nowhere, refuses. Code nested in the bundle keeps
  the signature the command gave it.
- `resources` is optional: at most 4 files that Stim writes into
  `Contents/Resources` before it signs the bundle. Each key is a plain file
  name, no two differing only in case, and each value is the file's text, at
  most 4096 characters, with every
  `{bundleId}` replaced by the workspace's bundle id. A file the export already
  wrote there refuses.
- Stim checks the `release` list but builds only `debug`.
- One plugin macOS export runs at a time on a Mac, and another `stim macos`
  waits for it: Godot writes the entitlements it signs with to a fixed name in
  the user's temporary folder, which `TMPDIR` does not move.
- The build is not cached, since only a module's cache plan keys a plugin
  build, and never runs on a build machine. `--remote` or `macos.remote` places the app like a Swift package's: on
  another Mac, Stim sends the `.app` built here and launches it there. The remote Mac re-signs it ad hoc, so the hosted
  copy runs without the export's entitlements and hardened runtime. A folder that also holds `Package.swift` keeps its Swift package
  build.
- For Godot, the project needs an export preset named `macOS` with
  `application/bundle_identifier` set, the macOS export template, and
  `rendering/textures/vram_compression/import_etc2_astc=true`. Godot picks
  `user://` from the project name, not the bundle id, so the plugin's
  `override.cfg` sets `application/config/custom_user_dir_name` to the
  workspace's bundle id: each worktree keeps its saves in
  `~/Library/Application Support/<bundle id>`, apart from the others and from
  an installed copy. `stim worktree remove` leaves that folder, as it leaves a
  Swift package app's data. Godot 4.6 or later export templates start in
  `Contents/Resources` and read the file there. Godot 4.5 and earlier read it
  from the working directory, which is the project root, so their worktrees
  share one `user://`, as do projects that set
  `application/config/disable_project_settings_override` and templates built
  with `disable_overrides=yes`.
- With App Sandbox off, Godot's macOS export deletes the file that
  `codesign/entitlements/custom_file` names after each export when that is an
  absolute path, which the editor's file picker writes, whether Stim or the
  editor runs the export
  ([Godot 4.7.2 cleanup](https://github.com/godotengine/godot/blob/ed1daf0bf001b61586d9930840f2f1394092c079/platform/macos/export/export_plugin.cpp#L2440-L2442)).
  Set it to a `res://` path, which Godot reads and leaves in place.

The rules for the manifest:

- `id` is lowercase letters, digits and hyphens, and is neither the id of a
  project type Stim bundles nor one an earlier plugin in the list declares.
- `name` is one line of at most 40 characters.
- `markers` are 1 to 16 names of files directly in the project root, with no
  path separator and no glob. Run Stim from the folder that holds them.

An entry that declares an id an earlier entry holds is rejected, so with
`["godot", "~/src/stim-plugin-godot"]` the directory is rejected, and with the
order reversed the installed plugin is.

One plugin serves a project. Of the entries in `plugins`, the first whose
detection matches a folder serves every platform there, and a later entry
that also matches never serves that folder or loads its module there, even
when the first builds nothing for the operation.

#### Detection by package dependency and owned folders

A manifest that declares `kinds.project` 3 can recognise a project by a
dependency its `package.json` declares, and can claim native folders inside
it:

```json
{
  "kinds": { "project": 3 },
  "project": {
    "id": "my-ui",
    "name": "My UI",
    "markers": ["app.json"],
    "packageDependencies": ["my-ui-core"],
    "ownedDirs": ["ios", "android"]
  }
}
```

- `packageDependencies` lists 1 to 8 npm package names. A folder that holds
  every marker matches only when its `package.json` declares one of them in
  `dependencies`, `devDependencies` or `peerDependencies`. A missing or
  invalid `package.json` means no match, never an error.
- `ownedDirs` lists up to 4 folders directly in the project root that belong
  to the project. Run from `ios/` or `android/`, Stim resolves to the project
  root and refuses there with the root's path, and discovery lists the root
  alone, not an Xcode or Gradle project inside it.
- Under 3 the `project` block is strict: a key this Stim does not know, at its
  top or in a target, launch block, output, cache or headroom entry, rejects the manifest,
  and `stim plugin list` says to run `stim engine update`. Under 1 and 2 an
  unknown key at the top of the block is ignored. Either key under 1 or 2
  rejects the manifest.

#### An iOS build

A manifest that declares `kinds.project` 2 can add an iOS target, built by
the plugin's own module:

```json
"stimPlugin": {
  "kinds": { "project": 2 },
  "project": {
    "id": "my-engine",
    "name": "My Engine",
    "markers": ["engine.cfg"],
    "module": "plugin.mjs",
    "targets": { "ios": {} }
  }
}
```

- `module` is a path inside the plugin directory. A path that climbs out,
  or a symbolic link to a file outside it, rejects the plugin.
- Stim imports the module with Node as JavaScript and never strips
  TypeScript types: Node refuses to strip them under `node_modules`, where
  `stim plugin add` installs plugins. A plugin written in TypeScript compiles
  to `.mjs` before it is packed and names the built file, as the plugins in
  Stim's repository do (`dist/exact-plugin.mjs`, built from
  `src/exact-plugin.ts` and typed against `stim/plugin`).
- Stim loads the module only for selected iOS runs, plans, builds and doctor
  checks, for the same Android ones when the module builds Android (below),
  for the top-level `doctor` below, on a build machine for an
  added plugin's offloaded build, and for the cleanup members below. Plain `stim
doctor` can include iOS checks. Discovery and unrelated commands leave the
  module unloaded.
- The whole folder is excluded when Stim recognises a built-in project there,
  regardless of which operations the built-in serves. This includes React
  Native, Expo and their conventional native subfolders, Swift packages,
  native Android projects with Gradle settings and a wrapper, and Xcode
  containers, including macOS-only ones and those without a runnable iOS
  scheme. Stim also skips the module when it cannot read files needed for
  recognition. An ordinary Node manifest or the rootless browser adapter
  alone does not establish a built-in project folder. If the exclusion
  blocks the plugin's iOS operation, Stim reports `STIM_NO_PROJECT`.
  For React Native and Expo native folders, Stim checks for an app ancestor
  whose conventional `ios` or `android` directory resolves to the same folder.
  It considers ancestors of the supplied path and the resolved folder.
  It does not search other directories for symlinks pointing back to the
  folder. A direct visit to an external symlink target needs its own
  built-in project evidence if neither ancestor chain identifies an owner.
- A built-in integration that serves the operation takes precedence.
- The module exports `createProjectPlugin(host)` (`ProjectPluginModule` in
  `stim/plugin`). `host.exec(file, args, { timeoutMs })` runs a program in
  the project root with no shell and returns its exit code and output.
- It returns `{ ios }` (`ProjectPluginIos`), plain functions over plain
  data. Two are required: `build` returns the build's program (an absolute
  path, which may be inside the project), arguments and environment, and
  `result` reads the built `.app` from the build's output. `build` receives
  the selected scheme (`--scheme` or the `ios.scheme` setting) in `scheme`,
  the configuration, and the effective simulator artifact architecture in
  `arch` (`arm64`, `x86_64`, or `all` for a universal simulator app). The others are optional, and Stim uses a default for any
  that is left out: `configurationProblem` checks `--scheme` and
  `--configuration` (default: accept both), `bundleId` gives the app's bundle
  id (default: none), `simulator` says why a build needs a simulator of its
  own (default: no such need), `incremental` (default: unknown), `doctor`
  (default: no findings), the string `cacheIneligible`, why the build is
  not cached (default: a reason naming the plugin), and `cache`, the build's
  cache plan (default: no cache; see [Caching a plugin's
  build](#caching-a-plugins-build)). Each function can return data directly or
  in a Promise.
- `stim ios` boots the workspace's own simulator, runs that build, installs
  the app and launches it as a native process with no Metro.
- A plugin Stim installed can send its builds to a build machine with an
  optional `ios.offload` object (`ProjectPluginIosOffload`). `plan` gives the
  pins the machine checks its toolchain against, the payload the build reads
  and the checkout layout, or why the build stays here; `check` refuses a
  request the plugin cannot build. The optional `tools`, `source`, `project`
  and `env` list what the machine lacks, name the machine's checkout a second
  checkout beside the app is placed from, refuse a synced project and set the
  build's environment. The optional `dependencies(pins)` requests a frozen
  JavaScript install from the nearest synced lockfile before the build.
  Return `{}` for npm, pnpm or Yarn, or `{ bun: absolutePath }` to support Bun
  lockfiles too. Returning `null` or omitting the function skips the install.
  A build machine loads a plugin added with
  `stim plugin add` from its owner's install of the same package, version and
  lockfile integrity, and is skipped with `stim plugin add <package>@<version>`
  without it. A plugin loaded from a directory always builds on this
  machine.
- The optional string `ios.buildTool` is the tool `stim ios` names as
  running the build, in `compiling Debug with <tool>` and a failed build's
  report (default: the manifest's `module` path). A finding `doctor` returns
  may carry a `code`: a lowercase letter, then lowercase letters, digits and
  hyphens, at most 64 characters. `stim doctor --json` keeps it only for a
  plugin added with `stim plugin add`; for a plugin
  loaded from a directory the code is dropped. `doctor` and every `host.exec` it awaits share one 30-second
  member limit, so give each probe a `timeoutMs` that keeps their sum under
  it; a call past the limit, or a finding with a malformed code, reports that
  the plugin failed its doctor check.
- `stim status` prints `project: <name> (plugin <package>)` for a plugin
  project, followed by `, app: <bundle id>` when the workspace record holds a
  bundle id: the one `bundleId` gives before a build, or the one a local
  `stim ios` run reads from the built app.
- A module that is missing, fails to load, throws or returns the wrong shape
  stops the command with `STIM_NO_PROJECT`, naming the plugin and the reason.
  When the module fails to load or its `ios` object has the wrong shape, the
  remedy points to `stim doctor --platform ios`, run from the project folder,
  which loads the module and reports the same; `stim plugin test` does not
  import the module. When a function throws or returns the wrong shape, the
  remedy names it.
- Each selected operation starts a fresh worker. Startup, including import
  and factory execution, has a 30-second limit. Each member call has a
  separate 30-second limit. Stim ends the worker and aborts and drains
  outstanding `host.exec` work when the operation ends, including on failure
  or cancellation. A new operation reads updated plugin code.
- The worker isolates the module's lifetime and shares Stim's OS permissions.
  Children spawned directly by the module fall outside the host's exec drain.

#### An Android build by the module

A manifest that declares `kinds.project` 3 can leave `build` out of
`targets.android`, and the module builds Android the way it builds iOS:

```json
"stimPlugin": {
  "kinds": { "project": 3 },
  "project": {
    "id": "my-engine",
    "name": "My Engine",
    "markers": ["engine.cfg"],
    "module": "plugin.mjs",
    "targets": { "ios": {}, "android": {} }
  }
}
```

- The object `createProjectPlugin(host)` returns gives `android`
  (`ProjectPluginAndroid`). `build` receives the project root, the selected
  variant (`--variant` or the `android.variant` setting, null for the default
  debug build), whether Stim launches a release build, the emulator ABI the
  build needs to cover (null for every ABI) and the environment, and returns
  the build's program (an absolute path), arguments and environment. `result`
  reads the APK, absolute or relative to the project root, and diagnostics
  from the build's output. `variantProblem` (default: every variant builds),
  `buildTool` (default: the `module` path), `cache` (default: no cache; see
  [Caching a plugin's build](#caching-a-plugins-build)) and `doctor`
  (default: no findings) are optional.
- `stim android` runs the build in the project root with no shell, setting
  `ANDROID_HOME` to Stim's Android SDK when neither it nor
  `ANDROID_SDK_ROOT` is set. It takes the APK only after an exit with code 0,
  verifies it, then installs and launches it on the workspace's own emulator
  as a native process with no Metro. The build is never sent to a build
  machine, and a physical or hosted device refuses.
- The module loads for Android under the same rules as for iOS: never in a
  built-in project folder, in a fresh worker per operation with the same
  limits, and a failure stops the command with `STIM_NO_PROJECT` and a
  remedy that points to `stim doctor --platform android`.
- `stim doctor --platform android` runs the top-level `doctor`, then
  `android.doctor`, in one worker.
- A `targets.android` that declares `build` runs that command and never loads
  the module for Android. Under `kinds.project` 1 and 2, `build` is required.

#### Caching a plugin's build

A module's `ios` and `android` may give `cache(input)`. It receives the same
object as `build` and returns a `ProjectPluginCachePlan`, or
`{ ineligible: "<why>" }` to build this one uncached:

```js
cache: ({ root, configuration }) =>
  configuration === 'Release'
    ? { ineligible: 'release builds embed the app code' }
    : {
        inputs: [
          { name: 'ios', path: 'ios', gitVisible: true },
          { name: 'package.json', path: 'package.json' },
          { name: 'pkg/my-runtime', path: '/abs/node_modules/my-runtime' },
        ],
        excluded: ['ios/build'],
        parameters: { sdk: '1.2.0' },
        environment: ['MY_ENGINE_HOME'],
        relocatable: true,
      },
```

- `inputs` are 1 to 256 files or folders, each under a name of plain
  segments joined by `/`. A path is absolute or relative to the root. A
  missing input builds uncached unless it is `optional`. A `gitVisible`
  input hashes only the files git lists in the project's repository.
- `excluded` lists up to 16 folders the walk skips, `parameters` holds plain
  JSON values, at most 16 KB, that change the build, and `environment` names
  up to 32 variables the build reads; a path of the project root in a value is
  keyed apart from the root, so it matches in every worktree.
- Stim calls `cache` in a worker of its own, which loads the module and runs
  `createProjectPlugin` again; `cache` shares no state with `build`.
- Stim adds the plugin's package, version and integrity, the project type, the
  build's selectors and the toolchain (Xcode and its SDK, or the JDK, Android
  SDK and Gradle user files) to the key. Unless `relocatable` is true, the
  key also holds the project root, so another worktree builds again.
- A hit installs the cached app with no `build` call. A miss names the input
  that changed. After a miss Stim asks for the plan again and stores the app
  only when the inputs did not change during the build; otherwise it prints
  `not stored:` with the input that changed.
- A throw, the 30-second limit (which ends the `cache` worker), a plan of the
  wrong shape or an input Stim cannot hash builds uncached and the miss line
  says why, and so does every
  build of a plugin loaded from a directory, which has no version to key by.
- The app stays in this machine's cache: no cache provider, build machine or
  peer stores or serves it. `stim ios --plan` and `stim android --plan`
  do not look up plugin builds.

#### Launch arguments

A manifest that declares `kinds.project` 3 can give the app fixed launch
arguments on iOS and string extras on Android:

```json
"targets": {
  "ios": { "launch": { "arguments": ["-MyEngineVerbose", "YES"] } },
  "android": {
    "build": { "debug": ["my-engine", "--export-apk", "{output}"], "output": "apk" },
    "launch": { "extras": { "MyEngineVerbose": "YES" } }
  }
}
```

- `stim ios` passes `arguments` to `simctl launch` after the bundle id, and
  `stim android` passes each extra to `am start` as `--es <name> <value>`.
- At most 16 arguments and 16 extras. Each value is a string of at most 256
  characters with no control character, and an extra's name matches
  `[A-Za-z_][A-Za-z0-9_.]*`. A value holding `{name}` rejects the manifest:
  placeholders are reserved for values Stim computes.
- Stim records the values it passed. `stim revive` and every relaunch pass
  the recorded values, not the manifest's, so a manifest edit takes
  effect on the next `stim ios` or `stim android`.
- A hosted simulator cannot pass launch arguments: with `arguments`, `--remote
<machine>` refuses and `auto` launches on this Mac. On Android, an app with
  no launcher activity cannot get extras, so that launch fails.
- Either `launch` under `kinds.project` 1 or 2 rejects the manifest.

#### A dev server

A `kinds.project` 3 manifest can declare the dev server of its type, which
`stim start` runs and a debug launch uses:

```json
"devServer": {
  "command": ["my-engine", "serve", "--port", "{port}"],
  "env": { "MY_ENGINE_URL": "{devServerUrl}" },
  "ready": { "path": "/health" }
},
"targets": {
  "ios": { "launch": { "devServerArguments": ["-MyEngineServer", "{devServerUrl}"] } },
  "android": { "launch": { "devServerExtras": { "MyEngineServer": "{devServerUrl}" } } }
}
```

- `command` follows the executable rules of a build command. An argument that
  is exactly `{root}` becomes the project root, and one that is exactly
  `{port}` becomes the workspace's dev server port. `env` holds up to 8
  variables, whose values may contain `{port}` and `{devServerUrl}`
  (`http://localhost:<port>`). `ready.path` is the path whose GET answers 2xx
  once the server is ready.
- Stim's daemon runs the server with no shell in the project root, in its own
  process group, with output in the workspace's `metro.*` logs, and stops it by
  signalling the group. A `metro.command` setting still wins.
- It records the command, environment and probe when it starts the server, so
  `stim status`, `stim stop` and a restart never read the manifest again.
- A Debug launch on an iOS simulator and a debug launch on an Android emulator
  start the server first, run `adb reverse` for its port on Android, and pass
  `devServerArguments` or `devServerExtras` after the static launch data, each
  `{devServerUrl}` replaced. A release launch passes neither.
- The launch is verified when the app's process is alive and the server
  answers. A hosted simulator cannot reach it, so a Debug launch refuses
  `--remote <machine>` and `auto` runs it on this Mac. `stim reload` and
  `stim start --reset-cache` refuse, and so does Windows.

#### Device log errors

A `kinds.project` 3 manifest can declare which lines of the app's device log
are app errors, for a runtime that reports errors only to the console:

```json
"deviceLogErrors": { "patterns": ["MyEngine (Uncaught )?Error:"], "level": "error" }
```

- `patterns` holds 1 to 8 JavaScript regular expressions of at most 256
  characters, matched against the first 1024 characters of each device log
  message. Stim tests them on every line, so keep them linear: a nested
  quantifier such as `(a+)+` can stall device logs. `level` is `"error"`
  (the default) or `"fatal"`.
- A matching line is recorded with `event: "app_error"`, so `stim logs
--errors` shows it, and a verified launch prints it and ends in a warning.
  The patterns are read when Stim starts collecting the device log, so an
  edit applies after `stim stop`. The console of a physical iPhone is not
  matched.
- A Stim that does not know the field rejects the manifest with the
  `stim engine update` remedy.

#### A doctor of its own

A `kinds.project` 2 manifest may name a `module` without declaring
`targets.ios`, for a plugin that builds only for Android or macOS. The object `createProjectPlugin(host)` returns can give a
top-level `doctor`, with or without `ios`:

```js
async doctor() {
  const { code } = await host.exec('my-engine', ['--version'], { timeoutMs: 5000 });
  return code === 0 ? [] : [{ level: 'cost', title: 'My Engine is missing', detail: 'my-engine is not on PATH', fix: null }];
},
```

- Every `stim doctor` that checks a platform the plugin serves in that
  folder reports its findings, with or without `--platform`; a plugin with
  no `targets` serves none, so it gets no doctor. `ios.doctor` still runs only when the doctor
  checks iOS, after the top-level one and in the same worker, or in a new
  one when the top-level call ran past its limit.
- Otherwise it runs in a fresh worker whose `host.root` is the project root.
  Startup and the call have the 30-second limits, a failure reports that the
  plugin failed its doctor check, and a finding's `code` is kept only for a
  plugin Stim installed, as for `ios.doctor`.
- Stim never loads the module for it in a folder it recognises as a built-in
  project, for a plugin that is off, or for a machine-access request. Without
  the member, the plugin reports no findings.

#### Build folders, tool caches and disk headroom

A `kinds.project` 2 manifest can also tell Stim about the files its projects
write. Stim reads this data without loading the module:

```json
"outputs": [{
  "dir": "target",
  "beside": ["engine.cfg"],
  "deletedWhole": true,
  "notCopied": "My Engine refuses a target/ built in another checkout",
  "ownedEntries": ["receipts"],
  "keptFiles": ["engine.lock"],
  "unenteredDirs": [".locks"],
  "notProfiles": [".swept"],
  "useRecord": "ledger.json"
}],
"caches": [{ "inHome": [".cache", "my-engine"], "label": "My Engine's cache", "note": "(when no build runs)" }],
"headroomGb": { "ios": 20 }
```

- `outputs` are at most 8 build folders shaped like a Cargo `target/`, which
  Stim's Cargo cleaner manages. `dir` is a folder directly in the project root
  and `beside` lists 1 to 16 files next to it that make it this project's
  output. Only `dir` and `beside` are required. With `deletedWhole` the folder
  is build output. Unless the module cleans it (below), Stim keeps a declared
  folder whole rather than deleting it, and keeps any `target/` that holds the
  `useRecord` file, because only the plugin's code can read those records. Warm leaves a folder with `notCopied`
  out of a new worktree and prints that reason. A `target/` that holds one of
  the `ownedEntries` with no project beside it stays whole. The cleaner never
  deletes `keptFiles`, never enters `unenteredDirs`, and never trims
  `notProfiles` as a Cargo profile.
- `caches` are at most 8 folders under your home folder. When the disk is
  nearly full, Stim reports each one with the command that clears it, and
  never deletes it.
- `headroomGb` sets how many GB a cold `ios` or `android` build is expected to
  write, until the project has builds on record.
- An unknown field, an empty `beside` list, or any of these keys under
  `kinds.project` 1 rejects the manifest.

Stim reads this data from every plugin `plugins` turns on, installed or
loaded from a directory. For its own plugins, `godot`, `exact` and `nitro-ui`, it keeps a
copy of their markers, package dependencies and outputs, used while they are
not installed: discovery recognises a folder that matches them, and Stim keeps their
declared folders whole. In such a folder Stim refuses with
`STIM_NO_PROJECT`, and `stim doctor` reports the same, with the
`stim plugin add` command and the plugin's full package name. No plugin code
runs for any of this.

#### Cleaning build folders through the plugin

The object `createProjectPlugin(host)` returns can also give two optional
functions for the declared `outputs`:

```js
outputUse(dir) {
  // the newest use of each Cargo profile, from the records in useRecord
  return { lastUse: { debug: 1764547200000 }, recent: 'My Engine used it today' };
},
cleanOutput(dir, { dryRun }) {
  // what the project's own cleaner removed, or would remove with dryRun
  return { status: 'ok', remove: [`${dir}/debug`], kept: [], held: [] };
},
```

- Stim calls them only for a plugin that `plugins` turns on. A plugin of
  Stim's own that is not installed stays data only.
- `outputUse` runs when a cleanup pass reaches a `target/` that holds the
  `useRecord` file. Stim keeps each profile used more recently than the pass
  allows, and a delete of the whole folder keeps it after any use in the last
  day.
- `cleanOutput` runs when Stim deletes the idle declared folder beside its
  project: first with `dryRun: true`, then for real. It runs only when the
  plugin serves that project, so the project declares one of its
  `packageDependencies` and no earlier `plugins` entry matches it first;
  otherwise Stim keeps the folder whole.
- The passes are Stim's background maintenance, the disk pressure steps
  (including those another project's build starts when the disk is short) and
  `stim gc`. A pass that meets no such folder loads nothing.
- Each call runs in a fresh worker. Startup and `outputUse` have the 30-second
  limits; each `cleanOutput` call, dry run or clean, has 240 seconds. `host.root`
  is the folder that holds the build folder.
- Stim never loads the module in a folder it recognises as a built-in
  project.
- If the module fails to load, lacks the function, throws, runs too long or
  returns the wrong shape, Stim keeps the folder.

#### The Godot plugin

Install it with `stim plugin add @stim-cli/plugin-godot` and run Stim from
the folder that holds `project.godot`. `stim status` names it a Godot project, `stim android`
exports it and runs it on the workspace's emulator, with `@stim-cli/plugin-godot`
1.1.0 or later `stim macos` exports it and runs it on this Mac (what that
needs is in [A macOS build](#a-macos-build)), and `stim ios` and `stim start` refuse with a
message that names Godot. What the project and the machine need for Android:

- An export preset named `Android` in `export_presets.cfg`, with
  `package/unique_name` set and the `arm64-v8a` architecture on. Commit that
  file.
- `rendering/textures/vram_compression/import_etc2_astc=true` in
  `project.godot`.
- `godot` on `PATH`, at version 4, with the Android export template of the
  same version installed.
- The Android SDK path, the JDK path and a debug keystore in Godot's editor
  settings (Editor Settings, Export, Android).
- For `--variant release`, a release keystore. Godot 4.1 or later reads
  `GODOT_ANDROID_KEYSTORE_RELEASE_PATH`, `GODOT_ANDROID_KEYSTORE_RELEASE_USER`
  and `GODOT_ANDROID_KEYSTORE_RELEASE_PASSWORD` from the environment of
  `stim android`. Keystore fields set in the editor's preset are saved in
  `.godot/export_credentials.cfg`, which is not committed, so the environment
  variables are the path that works in every checkout. Without a keystore the
  release export fails and Stim refuses it.

A project in a subfolder is not found from the repository root.

With `@stim-cli/plugin-godot` 1.2.0 or later, `stim doctor` in the project
runs the plugin's module, which reads the presets in `export_presets.cfg` and
reports what would make `stim android` or `stim macos` fail: `godot` missing
from `PATH` or not Godot 4, the export templates of its version missing for a
preset that uses them, or a custom template a preset names missing, no preset
named `Android` or `macOS`, and the frame pacing setting below. A project with
only an Android preset gets no macOS findings. The Godot doctor checks every
target the plugin builds on this host, so on a Mac
`stim doctor --platform android` still reports the macOS preset and template
findings.

Limits:

- On Stim's Android emulator, Godot 4.4 to 4.7 with the Forward+ or Mobile
  renderer (both Vulkan) can show a black screen: these versions hand the
  frame pacing library the same Vulkan queue, and upstream reproduced it on
  4.6.3 and 4.7. The log shows
  `Couldn't present to Vulkan queue`. Stim still reports the launch as alive,
  since the process runs. Godot hands its frame pacing library (Swappy) a
  different Vulkan queue than the one it presents on, because the emulator's
  gfxstream driver returns a new queue on each request
  ([godotengine/godot#121035](https://github.com/godotengine/godot/issues/121035)),
  fixed for Godot 4.8 by
  [godotengine/godot#121701](https://github.com/godotengine/godot/pull/121701).
  Either workaround renders: set
  `display/window/frame_pacing/android/enable_frame_pacing=false` in
  `project.godot`, or use the Compatibility renderer. `stim doctor` reports
  the setting for Godot 4.4 to 4.7; 4.0 to 4.3 have no frame pacing.
- The plugin has no iOS target. Godot's official iOS export templates ship a
  simulator library with only an x86_64 slice
  ([godotengine/godot#118161](https://github.com/godotengine/godot/issues/118161),
  [godotengine/godot#122379](https://github.com/godotengine/godot/issues/122379)),
  and iOS 27 simulators run arm64 only. Godot may drop simulator support
  altogether
  ([godotengine/godot#122365](https://github.com/godotengine/godot/pull/122365)).
- Stim's build-output cleanup, in `stim gc` and stimd's passes, never deletes
  `.godot/` of a checkout that stays. With the plugin installed it removes
  only what Godot rebuilds from the project: `imported/`, `exported/`,
  `shader_cache/` and `mono/`, keeping `imported/` when `project.godot` or
  `override.cfg` mentions `reimport_missing_imported_files` or cannot be read,
  since with that setting off Godot does not rebuild it. `export_credentials.cfg` (keystore secrets) and
  `editor/` (editor state) stay, and so does all of `.godot/` on a machine
  without the plugin. `.godot/` is the only build output the manifest
  declares, so `android/build` stays. Removing a finished linked worktree
  still deletes the whole folder, `.godot/` included.

#### The NitroUI plugin

It needs a Stim release newer than 2.3.0, since `stim plugin add` and the
plugin's `kinds.project` 3 are both newer than 2.3.0. Install it with
`stim plugin add @stim-cli/plugin-nitro-ui` and run Stim from the app's root: the folder that holds `app.json` and a `package.json` that
declares `nitro-ui-core`. `stim status` names it a NitroUI project, and its
`ios/` and `android/` folders belong to it, so a command run there resolves
to the root. Without the plugin, `stim ios`, `stim android` and `stim start`
in that folder refuse and print the `stim plugin add` command.

- `stim ios` runs `nitro-ui prepare` with the first `bun` on `PATH`, builds
  the Xcode project and scheme `app.json` names with `xcodebuild` for the
  workspace's simulator, and launches the app. `--configuration` takes
  `Debug`, the default, or `Release`.
- `stim android` runs `nitro-ui prepare`, then the Gradle wrapper of the
  Android project `app.json` names, and installs the APK on the workspace's
  emulator. A debug build covers the emulator's ABI only.
- A Debug launch starts `nitro-ui start` on the workspace's dev server port
  and passes its URL to the app, so the app loads its JavaScript from it
  ([A dev server](#a-dev-server)). `stim start` runs the same server and
  `stim stop` stops it. A Release build launches without one.
- Stim caches a Debug build on iOS, and a `debug` variant or one ending in
  `Debug` on Android, in this machine's build cache, and another worktree of
  the app reuses it
  ([Caching a plugin's build](#caching-a-plugins-build)). Release builds and
  other variants are not cached, because they compile the app's JavaScript
  into the app.
- `stim doctor` reports an app whose dependencies are not installed, a missing
  or too old `bun`, an Xcode older than 27, and an NDK version the app's
  Gradle file pins that the Android SDK lacks.

What the app and the machine need:

- The app's dependencies installed with `bun install`, so `nitro-ui-cli` is in
  its `node_modules`.
- A `bun` on `PATH` that has `Bun.JSONC`, which `nitro-ui prepare` calls.
- For iOS, Xcode 27 or later.
- For Android, the Android SDK, the NDK version the app's Gradle file pins,
  and macOS or Linux: Windows refuses, because NitroUI builds with
  `gradlew.bat`.

Limits:

- The build cache key holds the files of `ios/`, `android/` and the folders
  `app.json` `modules` names, gitignored files such as an `xcconfig` with
  secrets or `google-services.json` included, but not the outputs builds write
  there: `build`, `.build`, `.cxx`, `.gradle`, `.kotlin`, `.swiftpm`,
  `xcuserdata`, `DerivedData`, `.idea`, `nitrogen/generated`, `node_modules`
  and `.DS_Store`, and editor backup and swap files. Of
  `ios/NitroUI.xcodeproj/project.xcworkspace` it keys the Swift package pins
  of `Package.resolved`, not the whole file, and the SwiftPM registry and
  mirror configuration, so a worktree whose SwiftPM `originHash` differs reuses the app.
  A build run with `GIT_DIR` set, or with a native project outside the app
  folder, is not cached.
- A new app's first iOS build writes `Package.resolved` and prints
  `not stored:`. Commit that file, or the first build of each new worktree
  builds again.
- A hosted simulator does not run a Debug build, because it cannot reach the
  dev server on this Mac. `stim reload` and `stim start --reset-cache`
  refuse.
- The dev server command looks for `nitro-ui-cli` only under the app's own
  `node_modules`, so a hoisted install passes `stim doctor` but fails
  `stim start` and Debug launches. `stim revive` after an idle stop does not
  restart the server, and Stim does not see whether the app fetched its
  bundle, so the launch is reported once the app runs and the server answers
  ([#6931](https://github.com/appandflow/stim/issues/6931)).
- On iOS, a missing `nitro-ui-cli` or `bun` refuses the build with a remedy
  that names the plugin's `ios.build()`; `stim doctor` gives the right fix.
  Stim can report the wrong bundle id before the build when the app takes it
  from an `xcconfig` and another target sets one in the project
  ([#6927](https://github.com/appandflow/stim/issues/6927)).
- On Android, `stim doctor` does not check for CMake, and
  `stim android --plan` on Windows says it will build where the build then
  refuses ([#6929](https://github.com/appandflow/stim/issues/6929)).

Stim rereads the list when the setting or a named `package.json` changes.
`stim plugin list` shows each entry and why Stim rejects one,
`stim doctor` reports a rejected entry, and `stim plugin test <directory>`
checks the manifest and the module's path without importing the module.

<PromptBox
title="Add a project type"
response={`plugins now lists @stim-cli/plugin-godot at the version it installed. stim plugin list shows it accepted, and stim status names this folder a Godot project.`}

>

{`Install the Godot project plugin with stim plugin add @stim-cli/plugin-godot. Then run stim plugin list and stim status here and tell me what they report.`}
</PromptBox>

<PromptBox
title="Test a plugin"
response={`stim plugin test . passed 12 of 12 checks for the transport kind.`}

>

{`Run stim plugin test . in this plugin package and fix every failing check. Import only types from stim/plugin.`}
</PromptBox>
