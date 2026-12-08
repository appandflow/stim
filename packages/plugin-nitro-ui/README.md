# @stim-cli/plugin-nitro-ui

A [Stim](https://github.com/appandflow/stim) project plugin for NitroUI apps.
Stim recognizes a folder that holds `app.json` and
whose `package.json` declares `nitro-ui-core`, and treats its `ios/` and
`android/` folders as part of that one project.

`stim ios` builds the app for the workspace's own simulator and launches it.
The plugin runs `nitro-ui prepare` with the first `bun` on `PATH`, then
`xcodebuild` on the Xcode project and scheme `app.json` names (by default
`ios/NitroUI.xcodeproj` and `NitroUI`) into `.nitro/build`, as `nitro-ui ios`
does. `--configuration` takes `Debug`, the default, or `Release`. A Debug
launch starts `nitro-ui start` on the workspace's dev server port, as
`stim start` does, and passes the server's URL with `-NitroUIDevServerURL`, so
the app loads its JavaScript from it. A Release build launches without a dev
server.

`stim android` builds the app for the workspace's own emulator and launches
it. The plugin runs `nitro-ui prepare`, then the Gradle wrapper of the Android
project `app.json` names (by default `android/`) with the task
`:app:record<Variant>NitroUIApk`, as `nitro-ui android` does, and installs the
APK that `.nitro/android/apks/<variant>.json` lists. A Debug build covers the
emulator's ABI only; `--variant release` builds every ABI NitroUI supports. A
debug launch starts the same dev server, reverses its port with `adb reverse`
and passes its URL in the `NitroUIDevServerURL` extra.

Stim caches a Debug build on iOS and a debug variant (`debug` or one ending
in `Debug`) on Android in this machine's build cache, and another worktree of
the app reuses it. The key holds the native project's files and the folders
of `app.json` `modules`, gitignored files included, such as a secrets
`xcconfig`, `google-services.json` or `local.properties`, but not the outputs
builds write there (`build`, `.build`, `.cxx`, `.gradle`, `.kotlin`,
`.swiftpm`, `xcuserdata`, `DerivedData`, `.idea`, `nitrogen/generated`,
`node_modules` and `.DS_Store`, and editor backup and swap files). It also holds `app.json`, `package.json`, `bun.lock`, each
NitroUI package the build compiles, the Bun version, the SDK version,
`ORG_GRADLE_PROJECT_nitroUIAbis`, the SVGs the build packages and, on iOS,
the Swift package pins of
`ios/NitroUI.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved`:
each package and the version or revision it resolved to, not the rest of the
file, whose `originHash` differs in each checkout, plus the SwiftPM
registry and mirror configuration files next to it. A Debug app
reads SVGs only from its own resources, and the bundler packages only the
ones the bundle renders, so the plan bundles the app with `nitro-ui bundle`
into a `.nitro/stim-svgs-*` folder of its own to find them. A JavaScript change that renders no new
SVG keeps the cached app, since the app loads its JavaScript, bitmaps and
fonts from the dev server. Release builds and other Android variants are not
cached, because they compile the app's JavaScript into the app, and neither
is an Android build whose `local.properties` names another SDK than
`ANDROID_HOME`, a build run with `GIT_DIR` set, or a native project outside the app folder. Xcode writes `Package.resolved` on the first build of a new
app, so that build prints `not stored:` with its pins. Commit it, or the first
build of each new worktree builds again instead of reusing the app.

`stim start` runs `nitro-ui start` with `NITRO_DEV_SERVER_URL` set to the
workspace's port, and `stim stop` stops it. A hosted simulator does not run a
Debug build, because it cannot reach the dev server on this Mac.

`stim doctor` reports an app whose dependencies are not installed, a missing
`bun` or one too old for `nitro-ui prepare`, an Xcode older than 27, and an
NDK version the app's Gradle file pins that the Android SDK lacks.

Stim reads the `stimPlugin` block of its `package.json` as data. It declares
the `.nitro` folder as a build output that Stim keeps whole and that
`stim worktree add` leaves out of a new worktree, because `nitro-ui prepare`
writes it with absolute paths of the checkout that ran it.

It needs a Stim release newer than 2.3.0, which has `stim plugin add` and
reads the plugin's `kinds.project` 3. Install it once on each machine that
runs NitroUI apps, including CI hosts.
`stim plugin add` installs the package into a folder Stim owns and adds it to
the machine setting `plugins`, keeping the entries already there. If Stim is
not installed globally, replace `stim` with `npx stim`.

```bash
stim plugin add @stim-cli/plugin-nitro-ui
```

What the app and the machine need, and the known limits
([#6927](https://github.com/appandflow/stim/issues/6927),
[#6929](https://github.com/appandflow/stim/issues/6929),
[#6931](https://github.com/appandflow/stim/issues/6931)), are in
[The NitroUI plugin](https://stim.appandflow.com/docs/programmatic-api#the-nitroui-plugin).

## Development

The module is written in TypeScript in `src/`, typed against `stim/plugin`.
`pnpm run build` compiles `src/nitro-ui-plugin.ts`, which the manifest's
`module` names, to `dist/nitro-ui-plugin.mjs`.
