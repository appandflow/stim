# @stim-cli/plugin-nitro-ui

A [Stim](https://github.com/appandflow/stim) project plugin for NitroUI apps.
It is not published yet. Stim recognizes a folder that holds `app.json` and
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

Stim caches a Debug build on iOS and the debug variant on Android in this
machine's build cache, and another worktree of the app reuses it. The key
holds the native project's files that git lists, `app.json`, `package.json`,
`bun.lock`, the app's SVG files outside `node_modules`, each NitroUI package
the build compiles, the folders of `app.json` `modules`, the Bun version and
the SDK version. A change to the app's JavaScript or bitmaps keeps the cached
app, since the app loads them from the dev server; an SVG change builds again,
because a Debug app reads SVGs only from its own resources. Release builds and
other Android variants are not cached, because they compile the app's
JavaScript into the app. Xcode writes
`ios/NitroUI.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved`
on the first build of a new app, so that build prints `not stored:` with
that file. Commit it, or each new worktree builds once more.

`stim start` runs `nitro-ui start` with `NITRO_DEV_SERVER_URL` set to the
workspace's port, and `stim stop` stops it. A hosted simulator does not run a
Debug build, because it cannot reach the dev server on this Mac.

`stim doctor` reports an app whose dependencies are not installed and a `bun`
on `PATH` too old for `nitro-ui prepare`.

Stim reads the `stimPlugin` block of its `package.json` as data. It declares
the `.nitro` folder as a build output that Stim keeps whole and that
`stim worktree add` leaves out of a new worktree, because `nitro-ui prepare`
writes it with absolute paths of the checkout that ran it.

Until it is published, turn it on by adding this folder to the machine setting
`plugins` as a directory entry. If Stim is not installed globally, replace
`stim` with `npx stim`.

```bash
stim settings set plugins '["/path/to/stim/packages/plugin-nitro-ui"]'
```

## Development

The module is written in TypeScript in `src/`, typed against `stim/plugin`.
`pnpm run build` compiles `src/nitro-ui-plugin.ts`, which the manifest's
`module` names, to `dist/nitro-ui-plugin.mjs`.
