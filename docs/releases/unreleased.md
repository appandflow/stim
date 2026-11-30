# Unreleased

## Changed

- **An idle workspace keeps its build outputs.** After `idle.minutes` (15) without activity, or 2 minutes under memory pressure, the stim-daemon stops the dev server and shuts down the owned devices but no longer deletes the workspace's build outputs, so the next `stim ios` or `stim android` after a break rebuilds warm. The outputs go when the workspace goes dormant (`idle.dormantDays`, 1 day), when they pass `maintenance.workspaceOutputsMaxGb`, or when disk runs short on their volume; under disk pressure the idle stage still deletes the outputs it finds on a short volume. [#6721](https://github.com/appandflow/stim/issues/6721)
