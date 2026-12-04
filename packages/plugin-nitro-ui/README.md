# @stim-cli/plugin-nitro-ui

A [Stim](https://github.com/appandflow/stim) project plugin for NitroUI apps.
It is not published yet and adds no build or run. Stim recognizes a folder that
holds `app.json` and whose `package.json` declares `nitro-ui-core`, treats its
`ios/` and `android/` folders as part of that one project, and answers
`stim ios` and `stim android` there with the plugin's own message.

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

The plugin has no module yet. Its module is written in TypeScript in `src/`,
typed against `stim/plugin`, and `pnpm run build` compiles the source file
the manifest's `module` names as `dist/<name>.mjs` from `src/<name>.ts`.
While the manifest names no module, the build writes nothing.
