# LLP 0031: Install scripts in the fingerprint

**Type:** Decision
**Status:** Active
**Systems:** Fingerprint, Builds
**Author:** Claude
**Date:** 2026-12-01
**Related:** LLP 0024, LLP 0009

[#6765](https://github.com/appandflow/stim/issues/6765) records the
maintainer's choice of the first option it lists:
Maintainer decision: "yes go ahead", 2026-12-01.

## Install scripts count as text

The native build key includes the text of the scripts an install runs from the
app's `package.json` and the one at the install root: `install` and `prepare`
with their `pre` and `post` scripts, and every script those call by name through
npm, pnpm, yarn or bun, with that script's `pre` and `post` scripts. A project's
own install step can write native inputs outside the lockfile (a downloaded
library, generated sources), and before this a newly added step kept the old key.

Stim does not trace the files a script runs or reads, such as
`node fetch-lib.js`: knowing which files a command reads means guessing, and
Stim never runs project scripts to find out. A project whose script reads
native inputs lists those files in `extraSources` or `cache.fingerprintInputs`.

A name is followed only after a package-manager call, never because a word
matches a script name, so `cd ios && pod install` does not pull in a
`scripts.ios` entry that users edit often. Misreading a call costs a cache
miss, never a false hit. Scripts of dependencies follow their locked identity
and are not read.

## The worker reinstalls when they change

A build worker reuses a dependency install while its marker digest matches.
The digest includes the same script text, so an edited install script runs
again on the worker before it compiles, and the artifact stored under the new
key reflects it.

## Code

- [The scripts an install runs](../packages/core/dependency-install.ts) and [the `package.json#install-scripts` row](../packages/stim-cli/src/fingerprint/inputs.ts).
