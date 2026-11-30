# Unreleased

## Added

- Project plugins can build and run an iOS app through `stim ios`. A `kinds.project` 2 manifest can declare `targets.ios` and a `module` inside the plugin directory. Stim uses a fresh worker only for selected iOS runs, plans, builds and doctor checks. Startup and each member call have separate 30-second limits. The worker isolates the module's lifetime and shares Stim's OS permissions. Stim drains outstanding `host.exec` calls at operation exit. Directly spawned children fall outside that cleanup. Unrelated commands, Android-only doctor and built-in project folders leave the module unloaded. The whole-folder exclusion includes Android-only projects and macOS Xcode containers. Version 1 and manifest-only Android targets keep their existing behavior. `stim/plugin` exports `ProjectPluginModule`, `ProjectPluginHost` and `ProjectPluginIos`. The module's `ios` object needs only `build` and `result`; every other member has a default stated on its type, and `build` receives the selected scheme, from `--scheme` or the `ios.scheme` setting. When the module fails to load or its `ios` object has the wrong shape, the remedy points at `stim doctor --platform ios` from the project folder, which loads it; when a member fails, the remedy names it. [#6680](https://github.com/appandflow/stim/issues/6680), [#6717](https://github.com/appandflow/stim/issues/6717)

## Removed (breaking)

- project 2: `PROJECT_API_VERSION` is 2. This Stim reads a `kinds.project` 1 manifest exactly as before; an older Stim refuses a `kinds.project` 2 manifest and asks for `stim engine update`. [#6680](https://github.com/appandflow/stim/issues/6680)

## Changed

- **`idle.minutes` defaults to 60.** A workspace now goes idle after an hour without activity instead of 15 minutes, so a break no longer stops the dev server and shuts down the owned simulators and emulators. Memory pressure still stops an idle workspace after 2 minutes, and `idle.dormantDays` is unchanged. A value you set still wins; to restore the 15-minute stop, run `stim settings set idle.minutes 15 --scope machine`. [#6734](https://github.com/appandflow/stim/issues/6734)
- **An idle workspace keeps its build outputs.** After `idle.minutes` (60) without activity, or 2 minutes under memory pressure, the stim-daemon stops the dev server and shuts down the owned devices but no longer deletes the workspace's build outputs, so the next `stim ios` or `stim android` after a break rebuilds warm. The outputs go when the workspace goes dormant (`idle.dormantDays`, 1 day), when they pass `maintenance.workspaceOutputsMaxGb`, or when disk runs short on their volume; under disk pressure the idle stage still deletes the outputs it finds on a short volume. [#6721](https://github.com/appandflow/stim/issues/6721)
