# LLP 0039: Build history by day

**Type:** Decision
**Status:** Active
**Systems:** Builds
**Author:** Claude
**Date:** 2026-12-17

[#7481](https://github.com/appandflow/stim/issues/7481) asked what Stim's
caches and builds did over the last week or month. `stats.json` holds all-time
counters for iOS and Android only, and the build ledger keeps the newest 500
builds, about three days on a busy machine. The maintainer approved a per-day
rollup kept for a year, read through `stim stats --since`:
Maintainer decision: "sure", 2026-12-17
([#7483](https://github.com/appandflow/stim/issues/7483#issuecomment-7825288430)).

## The rollup holds only what the ledger evicted

`$STIM_HOME/builds/daily.json` keeps one bucket per local calendar day and
platform. A build enters it when `builds.ndjson` evicts the build's line, in
the same write and under the same `builds.lock`, so a build is either in the
ledger or in the rollup, never both. A re-recorded build id replaces its
ledger line and evicts nothing. A query for a period reads the rollup's days
and folds the live ledger's records into the same day keys, so it needs no
de-duplication.

The ledger is renamed into place before the rollup. A crash between the two
loses the evicted build from the rollup instead of counting it twice later.
A rollup written by a newer Stim is left untouched, and the ledger append
still succeeds.

## Days, not timestamps

A bucket cannot be split, so a period starts at a local midnight: `--since 7d`
is today and the six days before it, and `--since 2026-12-01` starts at that
local date. The live ledger is cut at the same day boundary, so a build counts
the same before and after its eviction.

## A year, then the day goes

Each write drops days more than 365 days before the day of the build being
recorded. A bucket holds counters only, so a year stays small.

## Time saved is computed when read

The rollup stores sums, not estimates: succeeded hits and their duration, and
succeeded misses compiled on this machine and theirs, each less cleanup. Time
saved for a period is its hits times the mean cold run of every retained day,
less the period's hit durations, never below zero. Buckets are per platform,
not per project, so the estimate pools projects, and `--since` has no project
section.

## Counters other issues add

Ledger fields that #7481's sub-issues add are summed into the same bucket when
a record carries them: `compilerCache { kind, hits, total }` per kind
([#7484](https://github.com/appandflow/stim/issues/7484)) and
`gradleTasks { total, executed, fromCache, upToDate }`
([#7485](https://github.com/appandflow/stim/issues/7485)).

Code: `packages/core/state/build-daily.ts`,
`packages/stim-cli/src/engine/build-ledger.ts`,
`packages/stim-cli/src/commands/stats.ts`.
