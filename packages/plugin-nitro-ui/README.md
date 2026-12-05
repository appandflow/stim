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
build launches without a dev server, so it shows NitroUI's server list; Stim
does not run `nitro-ui start` yet. Stim caches no NitroUI build, and `stim
android` answers that the plugin builds for iOS only.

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
